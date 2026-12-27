#import <AppKit/NSRunningApplication.h>
#import <CoreAudio/AudioHardwareTapping.h>
#import <CoreAudio/CATapDescription.h>
#import <CoreAudio/HostTime.h>
#include <errno.h>
#include <math.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

enum { MaxSeconds = 12, MaxRate = 192000 };

static unsigned duration(const char *s) {
    if (*s < '1' || *s > '9') return 0;
    unsigned n = *s++ - '0';
    if (*s >= '0' && *s <= '9') n = n * 10 + (*s++ - '0');
    return !*s && n <= MaxSeconds ? n : 0;
}

// Node child-process pipes on macOS can be Unix socket pairs.
static bool outputIsPipe(void) {
    struct stat st;
    if (fstat(STDOUT_FILENO, &st)) return false;
    if (S_ISFIFO(st.st_mode)) return true;
    struct sockaddr_storage addr;
    socklen_t size = sizeof(addr);
    return S_ISSOCK(st.st_mode) && !getsockname(STDOUT_FILENO, (struct sockaddr *)&addr, &size)
        && addr.ss_family == AF_UNIX;
}

typedef struct {
    char riff[4]; uint32_t size; char wave[4], fmt[4]; uint32_t fmtSize;
    uint16_t encoding, channels; uint32_t rate, byteRate; uint16_t blockSize, bits;
    char data[4]; uint32_t bytes;
} WaveHeader;
_Static_assert(sizeof(WaveHeader) == 44 && __LITTLE_ENDIAN__, "WAV requires little endian");

static WaveHeader header(uint32_t rate, uint32_t frames) {
    return (WaveHeader){{'R','I','F','F'}, 36 + frames * 4, {'W','A','V','E'}, {'f','m','t',' '},
                        16, 1, 2, rate, rate * 4, 4, 16, {'d','a','t','a'}, frames * 4};
}

static bool sendBytes(const void *data, size_t size) {
    const uint8_t *p = data;
    while (size) {
        ssize_t n = write(STDOUT_FILENO, p, size);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return false;
        p += n;
        size -= n;
    }
    return true;
}

enum { Collecting, Complete, BadTime, BadBuffer, BadSample, Silent };
typedef struct {
    int16_t *pcm;
    unsigned target, frames, rate;
    bool planar, signal;
    double ticksPerFrame, nextSample;
    uint64_t firstHost, lastHost;
    atomic_int result;
} Capture;
_Static_assert(ATOMIC_INT_LOCK_FREE == 2, "callback needs lock-free publication");

static int append(Capture *c, const AudioBufferList *in, const AudioTimeStamp *t) {
    const unsigned flags = kAudioTimeStampSampleHostTimeValid;
    if (!t || (t->mFlags & flags) != flags || !isfinite(t->mSampleTime) ||
        fabs(t->mSampleTime) >= 0x1p52 || (int64_t)t->mSampleTime != t->mSampleTime ||
        t->mHostTime <= c->lastHost || ((t->mFlags & kAudioTimeStampRateScalarValid) &&
        (!isfinite(t->mRateScalar) || t->mRateScalar <= 0))) return BadTime;
    if (!c->frames) c->firstHost = t->mHostTime;
    // Require exact sample continuity. Allow clock drift in the independent host clock.
    double elapsed = (t->mHostTime - c->firstHost) / c->ticksPerFrame;
    if ((c->frames && t->mSampleTime != c->nextSample) ||
        fabs(elapsed - c->frames) > c->rate * 0.002 + c->frames * 0.005) return BadTime;

    unsigned stride = c->planar ? 1 : 2;
    if (!in || in->mNumberBuffers != (c->planar ? 2u : 1u)) return BadBuffer;
    unsigned bytes = in->mBuffers[0].mDataByteSize;
    if (!bytes || bytes % (stride * sizeof(float))) return BadBuffer;
    for (unsigned i = 0; i < in->mNumberBuffers; ++i) {
        const AudioBuffer *b = &in->mBuffers[i];
        if (!b->mData || b->mNumberChannels != stride || b->mDataByteSize != bytes ||
            (uintptr_t)b->mData % _Alignof(float)) return BadBuffer;
    }
    const float *left = in->mBuffers[0].mData;
    const float *right = c->planar ? in->mBuffers[1].mData : left + 1;
    unsigned count = bytes / (stride * sizeof(float));
    if (count > c->target - c->frames) count = c->target - c->frames;
    for (unsigned i = 0; i < count; ++i) {
        for (unsigned ch = 0; ch < 2; ++ch) {
            float x = (ch ? right : left)[i * stride];
            if (!isfinite(x)) return BadSample;
            int16_t v = x >= 1 ? INT16_MAX : x <= -1 ? INT16_MIN : (int16_t)(x * 32768);
            c->pcm[2 * (c->frames + i) + ch] = v;
            c->signal |= v != 0;
        }
    }
    c->frames += count;
    c->nextSample = t->mSampleTime + count;
    c->lastHost = t->mHostTime;
    if (c->frames < c->target) return Collecting;
    return c->signal ? Complete : Silent;
}

static OSStatus receive(AudioObjectID device, const AudioTimeStamp *now, const AudioBufferList *in,
                        const AudioTimeStamp *time, AudioBufferList *out, const AudioTimeStamp *outTime,
                        void *context) {
    (void)device; (void)now; (void)out; (void)outTime;
    Capture *c = context;
    if (c->result == Collecting) c->result = append(c, in, time);
    return noErr;
}

static bool property(AudioObjectID object, AudioObjectPropertySelector key, void *value, UInt32 size) {
    AudioObjectPropertyAddress addr = {key, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
    UInt32 n = size;
    return !AudioObjectGetPropertyData(object, &addr, 0, NULL, &n, value) && n == size;
}

static AudioObjectID liveProcess(void) {
    NSString *bundle = @"com.ableton.live";
    NSArray<NSRunningApplication *> *apps = [NSRunningApplication runningApplicationsWithBundleIdentifier:bundle];
    if (apps.count != 1 || apps.firstObject.terminated) return 0;
    pid_t pid = apps.firstObject.processIdentifier;
    AudioObjectPropertyAddress addr = {kAudioHardwarePropertyTranslatePIDToProcessObject,
        kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
    AudioObjectID process = 0;
    UInt32 size = sizeof(process), running = 0;
    CFStringRef name = NULL;
    if (pid <= 0 || AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, sizeof(pid), &pid,
        &size, &process) || size != sizeof(process) || !process ||
        !property(process, kAudioProcessPropertyIsRunningOutput, &running, sizeof(running)) || !running ||
        !property(process, kAudioProcessPropertyBundleID, &name, sizeof(name))) return 0;
    return [bundle isEqualToString:CFBridgingRelease(name)] ? process : 0;
}

static bool validFormat(AudioStreamBasicDescription f) {
    unsigned bytes = f.mFormatFlags & kAudioFormatFlagIsNonInterleaved ? 4 : 8;
    return isfinite(f.mSampleRate) && f.mSampleRate >= 8000 && f.mSampleRate <= MaxRate &&
        f.mSampleRate == (unsigned)f.mSampleRate && f.mFormatID == kAudioFormatLinearPCM &&
        (f.mFormatFlags & ~(kAudioFormatFlagIsNonInterleaved | kAudioFormatFlagIsNonMixable)) ==
            kAudioFormatFlagsNativeFloatPacked && f.mChannelsPerFrame == 2 && f.mBitsPerChannel == 32 &&
        f.mFramesPerPacket == 1 && f.mBytesPerPacket == bytes && f.mBytesPerFrame == bytes;
}

static bool inputFormat(AudioObjectID tap, AudioObjectID device, AudioStreamBasicDescription *format) {
    AudioObjectPropertyAddress addr = {kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput,
                                       kAudioObjectPropertyElementMain};
    AudioStreamBasicDescription source;
    AudioObjectID stream;
    UInt32 n;
    double rate;
    return !AudioObjectGetPropertyDataSize(device, &addr, 0, NULL, &n) && n == sizeof(stream) &&
        !AudioObjectGetPropertyData(device, &addr, 0, NULL, &n, &stream) && n == sizeof(stream) &&
        property(tap, kAudioTapPropertyFormat, &source, sizeof(source)) && validFormat(source) &&
        property(device, kAudioDevicePropertyNominalSampleRate, &rate, sizeof(rate)) &&
        property(stream, kAudioStreamPropertyVirtualFormat, format, sizeof(*format)) && validFormat(*format) &&
        source.mSampleRate == rate && rate == format->mSampleRate;
}

static const char *capture(unsigned seconds) {
    AudioObjectID process = liveProcess();
    if (!process) return "expected exactly one running Ableton Live with active audio output";
    CATapDescription *desc = [[CATapDescription alloc] initStereoMixdownOfProcesses:@[@(process)]];
    desc.privateTap = YES;
    desc.muteBehavior = CATapUnmuted;
#if __MAC_OS_X_VERSION_MAX_ALLOWED >= 260000
    if (@available(macOS 26.0, *)) desc.processRestoreEnabled = NO;
#endif
    AudioObjectID tap = 0, device = 0;
    if (AudioHardwareCreateProcessTap(desc, &tap)) return "cannot create private Live tap; check system audio permission";
    NSDictionary *config = @{
        @kAudioAggregateDeviceNameKey: @"kalfa-capture",
        @kAudioAggregateDeviceUIDKey: NSUUID.UUID.UUIDString,
        @kAudioAggregateDeviceIsPrivateKey: @YES,
        @kAudioAggregateDeviceTapAutoStartKey: @NO,
        @kAudioAggregateDeviceTapListKey: @[@{@kAudioSubTapUIDKey: desc.UUID.UUIDString}]
    };
    // One shot. Even failed HAL teardown cannot leave a callback pointing at freed storage.
    static int16_t pcm[2 * MaxSeconds * MaxRate];
    static Capture c;
    AudioStreamBasicDescription format;
    AudioDeviceIOProcID proc = NULL;
    const char *error = "cannot create private tap-only device";
    if (AudioHardwareCreateAggregateDevice((__bridge CFDictionaryRef)config, &device)) goto destroyTap;
    error = "expected native stereo float PCM with matching tap and device rates";
    if (!inputFormat(tap, device, &format)) goto destroyDevice;
    c.rate = (unsigned)format.mSampleRate;
    c.planar = format.mFormatFlags & kAudioFormatFlagIsNonInterleaved;
    c.ticksPerFrame = AudioGetHostClockFrequency() / c.rate;
    if (!isfinite(c.ticksPerFrame) || c.ticksPerFrame <= 0) goto destroyDevice;
    c.target = c.rate * seconds;
    c.pcm = pcm;
    memset(pcm, 0, c.target * 4);
    error = "cannot register audio callback";
    if (AudioDeviceCreateIOProcID(device, receive, &c, &proc)) goto destroyDevice;
    error = "cannot start Live capture; check system audio permission";
    if (AudioDeviceStart(device, proc)) goto destroyProc;
    uint64_t deadline = clock_gettime_nsec_np(CLOCK_MONOTONIC) + (seconds + 2) * NSEC_PER_SEC;
    while (c.result == Collecting && clock_gettime_nsec_np(CLOCK_MONOTONIC) < deadline) usleep(5000);
    int result = c.result;
    error = "cannot stop Live capture";
    if (AudioDeviceStop(device, proc)) goto destroyProc;
    switch (result) {
        case Complete: error = NULL; break;
        case Silent: error = "no signal from Live; check playback and system audio permission"; break;
        case BadTime: error = "invalid or discontinuous Live timestamps"; break;
        case BadBuffer: error = "invalid stereo buffer"; break;
        case BadSample: error = "nonfinite Live sample"; break;
        default: error = "incomplete Live capture (timeout)"; break;
    }
    if (!error && (liveProcess() != process || !inputFormat(tap, device, &format) ||
        format.mSampleRate != c.rate || !!(format.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != c.planar))
        error = "Live process or audio format changed";
destroyProc:
    if (AudioDeviceDestroyIOProcID(device, proc)) error = "cannot remove audio callback";
destroyDevice:
    if (AudioHardwareDestroyAggregateDevice(device)) error = "cannot destroy private device";
destroyTap:
    if (AudioHardwareDestroyProcessTap(tap)) error = "cannot destroy Live tap";
    if (error) return error;
    WaveHeader wav = header(c.rate, c.target);
    return sendBytes(&wav, sizeof(wav)) && sendBytes(pcm, wav.bytes) ? NULL : "cannot write WAV to pipe";
}

static int selfTest(void);

int main(int argc, char **argv) {
    if (argc == 2 && !strcmp(argv[1], "--test")) return selfTest();
    unsigned seconds = argc == 2 ? duration(argv[1]) : 0;
    if (!seconds) {
        fputs("usage: kalfa-capture <seconds: 1-12> | --test\n", stderr);
        return 2;
    }
    if (!outputIsPipe()) {
        fputs("kalfa-capture: stdout must be a pipe\n", stderr);
        return 2;
    }
    signal(SIGPIPE, SIG_IGN);
    signal(SIGALRM, SIG_DFL);
    alarm(seconds + 10); // Backstop for blocked HAL calls or a stalled reader.
    @autoreleasepool {
        const char *error = capture(seconds);
        if (error) fprintf(stderr, "kalfa-capture: %s\n", error);
        return error != NULL;
    }
}

#define CHECK(expr) do { if (!(expr)) { fprintf(stderr, "failed: %s\n", #expr); return 1; } } while (0)
static int selfTest(void) {
    CHECK(duration("1") == 1 && duration("12") == 12 && !duration("13") && !duration("0"));
    CHECK(!duration("01") && !duration("+1") && !duration("1.5") && !duration("1 ") && !duration(""));
    AudioStreamBasicDescription f = {48000, kAudioFormatLinearPCM, kAudioFormatFlagsNativeFloatPacked,
                                     8, 1, 8, 2, 32, 0};
    CHECK(validFormat(f));
    f.mFormatFlags |= kAudioFormatFlagIsNonInterleaved;
    CHECK(!validFormat(f));
    f.mBytesPerPacket = f.mBytesPerFrame = 4;
    f.mSampleRate = 44100;
    CHECK(validFormat(f));
    f.mChannelsPerFrame = 1;
    CHECK(!validFormat(f));
    f.mChannelsPerFrame = 2;
    double invalid[] = {0, -1, 44100.5, MaxRate + 1, NAN, INFINITY};
    for (unsigned i = 0; i < sizeof(invalid)/sizeof(*invalid); ++i) {
        f.mSampleRate = invalid[i];
        CHECK(!validFormat(f));
    }
    int16_t pcm[8] = {0};
    Capture c = {.pcm = pcm, .target = 3, .rate = 48000, .ticksPerFrame = 1};
    float input[] = {-2, 2, 0.5, -0.5};
    AudioBufferList in = {1, {{2, sizeof(input), input}}};
    AudioTimeStamp t = {.mSampleTime = 20, .mHostTime = 100, .mFlags = kAudioTimeStampSampleHostTimeValid};
    CHECK(append(&c, &in, NULL) == BadTime);
    t.mFlags = kAudioTimeStampHostTimeValid;
    CHECK(append(&c, &in, &t) == BadTime);
    t.mFlags = kAudioTimeStampSampleHostTimeValid;
    CHECK(append(&c, NULL, &t) == BadBuffer);
    in.mBuffers[0].mDataByteSize--;
    CHECK(append(&c, &in, &t) == BadBuffer);
    in.mBuffers[0].mDataByteSize++;
    CHECK(append(&c, &in, &t) == Collecting && c.frames == 2);
    CHECK(append(&c, &in, &t) == BadTime);
    t.mHostTime += 2;
    t.mSampleTime = 23;
    CHECK(append(&c, &in, &t) == BadTime);
    t.mSampleTime = NAN;
    CHECK(append(&c, &in, &t) == BadTime);
    t.mSampleTime = 22;
    t.mHostTime = 1000;
    CHECK(append(&c, &in, &t) == BadTime);
    t.mHostTime = 102;
    receive(0, NULL, &in, &t, NULL, NULL, &c);
    CHECK(c.result == Complete && c.frames == 3 && pcm[6] == 0);
    CHECK(pcm[0] == INT16_MIN && pcm[1] == INT16_MAX && pcm[2] == 16384 && pcm[3] == -16384);
    WaveHeader wav = header(c.rate, c.frames);
    CHECK(!memcmp(&wav, "RIFF\x30\0\0\0WAVEfmt \x10\0\0\0\1\0\2\0"
                        "\x80\xbb\0\0\0\xee\2\0\4\0\x10\0data\x0c\0\0\0", sizeof(wav)));
    struct { UInt32 count; AudioBuffer buffers[2]; } pair = {2, {{1, 8, input}, {1, 8, input + 2}}};
    Capture p = {.pcm = pcm, .target = 2, .planar = true, .rate = 44100, .ticksPerFrame = 1};
    AudioBufferList *planes = (AudioBufferList *)&pair;
    CHECK(append(&p, &in, &t) == BadBuffer);
    pair.buffers[1].mDataByteSize = 4;
    CHECK(append(&p, planes, &t) == BadBuffer);
    pair.buffers[1].mDataByteSize = 8;
    CHECK(append(&p, planes, &t) == Complete && pcm[1] == 16384 && pcm[2] == INT16_MAX);
    Capture silent = {.pcm = pcm, .target = 2, .rate = 48000, .ticksPerFrame = 1};
    input[1] = INFINITY;
    CHECK(append(&silent, &in, &t) == BadSample);
    input[0] = NAN;
    CHECK(append(&silent, &in, &t) == BadSample);
    memset(input, 0, sizeof(input));
    silent.signal = false;
    CHECK(append(&silent, &in, &t) == Silent);
    fputs("kalfa-capture: offline tests passed\n", stderr);
    return 0;
}
