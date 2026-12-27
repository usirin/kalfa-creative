#include <AudioToolbox/AudioToolbox.h>
#include <mach-o/dyld.h>
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <limits>
#include <string>
#include <thread>
#include "timing.h"

#define CHECK(test) do { if (!(test)) { \
    std::fprintf(stderr, "host-test:%d: %s failed\n", __LINE__, #test); std::exit(1); } } while (0)

namespace {
constexpr UInt32 rate = 48000, maximum = 1024;
constexpr auto global = kAudioUnitScope_Global;
constexpr auto input = kAudioUnitScope_Input;
constexpr auto output = kAudioUnitScope_Output;

struct Host {
    AudioUnit unit{};
    const TestBlock* (*observation)() = nullptr;
    double beat = 0, bpm = 120, timeline = 0;
    Boolean playing = 1;
    unsigned beats = 0, transports = 0, pulls = 0;
    bool failTime = false, omitPlaying = false, replace = false, failInput = false;
    alignas(16) float source[2][maximum]{};
    alignas(16) float rendered[2][maximum]{};
    AudioTimeStamp stamp{};
    HostCallbackInfo callbacks{this, musical, nullptr, transport, nullptr};

    static OSStatus musical(void* ctx, double* beat, double* bpm) {
        auto& h = *static_cast<Host*>(ctx);
        ++h.beats;
        *beat = h.beat;
        *bpm = h.bpm;
        return h.failTime ? kAudioUnitErr_CannotDoInCurrentContext : noErr;
    }
    static OSStatus transport(void* ctx, Boolean* playing, Boolean*, double* sample, Boolean*, double*, double*) {
        auto& h = *static_cast<Host*>(ctx);
        ++h.transports;
        if (!h.omitPlaying) *playing = h.playing;
        if (sample) *sample = h.timeline;
        return noErr;
    }
    static OSStatus transport2(void* ctx, Boolean* playing, Boolean*, Boolean* changed, double* sample,
                               Boolean* cycle, double* start, double* end) {
        return transport(ctx, playing, changed, sample, cycle, start, end);
    }
    static OSStatus pull(void* ctx, AudioUnitRenderActionFlags*, const AudioTimeStamp* ts,
                         UInt32 bus, UInt32 frames, AudioBufferList* buffers) {
        auto& h = *static_cast<Host*>(ctx);
        CHECK(bus == 0 && buffers->mNumberBuffers == 2 && frames <= maximum);
        CHECK(ts->mSampleTime == h.stamp.mSampleTime);
        CHECK(h.beats == unsigned(h.callbacks.beatAndTempoProc != nullptr));
        CHECK(h.transports == unsigned(h.callbacks.transportStateProc || h.callbacks.transportStateProc2));
        ++h.pulls;
        if (h.failInput) return -1234;
        for (unsigned i = 0; i < 2; ++i) {
            auto& b = buffers->mBuffers[i];
            CHECK(b.mData && b.mNumberChannels == 1 && b.mDataByteSize == frames * 4);
            CHECK(reinterpret_cast<uintptr_t>(b.mData) % 16 == 0);
            if (h.replace) b.mData = h.source[i];
            else std::memcpy(b.mData, h.source[i], frames * 4);
        }
        return noErr;
    }

    template<class T> OSStatus set(UInt32 id, const T& value, UInt32 scope = global) {
        return AudioUnitSetProperty(unit, id, scope, 0, &value, sizeof(value));
    }
    template<class T> T get(UInt32 id, UInt32 scope = global) {
        T value{};
        UInt32 bytes = sizeof(value);
        CHECK(AudioUnitGetProperty(unit, id, scope, 0, &value, &bytes) == noErr && bytes == sizeof(value));
        return value;
    }

    explicit Host(bool testBundle) {
        char exe[PATH_MAX];
        UInt32 size = sizeof(exe);
        CHECK(_NSGetExecutablePath(exe, &size) == 0);
        auto path = std::filesystem::canonical(exe).parent_path() /
                    (testBundle ? "Kalfa Test Tap.component" : "Kalfa Tap.component");
        auto url = CFURLCreateFromFileSystemRepresentation(nullptr,
            reinterpret_cast<const UInt8*>(path.c_str()), std::strlen(path.c_str()), true);
        auto bundle = CFBundleCreate(nullptr, url);
        CFRelease(url);
        CHECK(bundle && CFBundleLoadExecutable(bundle));
        auto components = static_cast<CFArrayRef>(CFBundleGetValueForInfoDictionaryKey(bundle, CFSTR("AudioComponents")));
        CHECK(components && CFArrayGetCount(components) == 1);
        auto metadata = static_cast<CFDictionaryRef>(CFArrayGetValueAtIndex(components, 0));
        auto field = [metadata](CFStringRef key) {
            auto value = static_cast<CFStringRef>(CFDictionaryGetValue(metadata, key));
            CHECK(value && CFGetTypeID(value) == CFStringGetTypeID());
            return value;
        };
        CHECK(CFEqual(field(CFSTR("type")), CFSTR("aufx")));
        CHECK(CFEqual(field(CFSTR("manufacturer")), CFSTR("Klfa")));
        CHECK(CFEqual(field(CFSTR("subtype")), testBundle ? CFSTR("KTst") : CFSTR("KTap")));
        auto factory = reinterpret_cast<AudioComponentFactoryFunction>(
            CFBundleGetFunctionPointerForName(bundle, field(CFSTR("factoryFunction"))));
        observation = reinterpret_cast<decltype(observation)>(
            CFBundleGetFunctionPointerForName(bundle, CFSTR("KalfaTestBlock")));
        CHECK(factory && (observation != nullptr) == testBundle);
        AudioComponentDescription desc{kAudioUnitType_Effect, OSType(testBundle ? 'KTst' : 'KTap'), 'Klfa', 0, 0};
        auto component = AudioComponentRegister(&desc, field(CFSTR("name")), 65536, factory);
        CHECK(component && AudioComponentInstanceNew(component, &unit) == noErr);
        // The process-local registration retains the factory address until exit.
        stamp.mFlags = kAudioTimeStampSampleTimeValid;
        auto format = get<AudioStreamBasicDescription>(kAudioUnitProperty_StreamFormat, output);
        CHECK(format.mChannelsPerFrame == 2 && format.mBytesPerFrame == 4 &&
              (format.mFormatFlags & kAudioFormatFlagIsNonInterleaved));
        format.mSampleRate = rate;
        CHECK(!set(kAudioUnitProperty_StreamFormat, format, input));
        CHECK(!set(kAudioUnitProperty_StreamFormat, format, output));
        CHECK(!set(kAudioUnitProperty_MaximumFramesPerSlice, maximum));
        CHECK(!set(kAudioUnitProperty_SetRenderCallback, AURenderCallbackStruct{pull, this}, input));
        CHECK(!set(kAudioUnitProperty_HostCallbacks, callbacks));
    }
    ~Host() {
        CHECK(!AudioUnitUninitialize(unit));
        CHECK(!AudioComponentInstanceDispose(unit));
    }
    UInt32 id() {
        Float32 value = 0;
        CHECK(!AudioUnitGetParameter(unit, 0, global, 0, &value));
        CHECK(value >= 100000 && value <= 999999 && value == std::floor(value));
        return UInt32(value);
    }
    struct Stereo { UInt32 count; AudioBuffer channels[2]; };
    OSStatus render(Stereo& out, UInt32 frames, UInt32 bus = 0) {
        beats = transports = pulls = 0;
        AudioUnitRenderActionFlags flags = 0;
        return AudioUnitRender(unit, &flags, &stamp, bus, frames, reinterpret_cast<AudioBufferList*>(&out));
    }
    void block(UInt32 frames, bool valid = true, bool owned = false) {
        Stereo out{2, {}};
        for (unsigned i = 0; i < 2; ++i) {
            out.channels[i] = {1, maximum * 4, owned ? nullptr : rendered[i]};
            std::memset(rendered[i], 0xff, sizeof(rendered[i]));
        }
        CHECK(!render(out, frames) && pulls == 1);
        for (unsigned i = 0; i < 2; ++i) {
            const auto& b = out.channels[i];
            CHECK(b.mData && (owned || b.mData == rendered[i]) && b.mDataByteSize == 4 * frames);
            CHECK(!std::memcmp(b.mData, source[i], frames * 4));
        }
        if (observation) {
            const auto& observed = *observation();
            CHECK(observed.frames == frames && observed.rate == rate);
            CHECK(observed.silent == (!valid || !playing));
            const auto& t = observed.time;
            CHECK(t.valid == valid);
            if (valid) {
                CHECK(t.playing == bool(playing) && t.beat == beat && t.bpm == bpm);
                CHECK(t.sample == ((stamp.mFlags & kAudioTimeStampSampleTimeValid) ? stamp.mSampleTime : timeline));
            }
        }
        stamp.mSampleTime += frames;
        if (playing) beat += frames * bpm / (60.0 * rate);
    }

    void check() {
        const auto number = id();
        UInt32 bytes = 0;
        Boolean writable = true;
        CHECK(!AudioUnitGetPropertyInfo(unit, kAudioUnitProperty_ParameterList, global, 0, &bytes, &writable));
        CHECK(bytes == sizeof(AudioUnitParameterID) && !writable);
        CHECK(!AudioUnitGetPropertyInfo(unit, kAudioUnitProperty_HostCallbacks, global, 0, &bytes, &writable));
        CHECK(bytes == sizeof(HostCallbackInfo) && writable);
        auto p = get<AudioUnitParameterInfo>(kAudioUnitProperty_ParameterInfo);
        CHECK(get<UInt32>(kAudioUnitProperty_ParameterList) == 0);
        CHECK((p.flags & kAudioUnitParameterFlag_IsReadable) && !(p.flags & kAudioUnitParameterFlag_IsWritable));
        CHECK(p.name == std::string("Tap ID ") + std::to_string(number));
        CHECK(p.cfNameString && (p.flags & kAudioUnitParameterFlag_HasCFNameString));
        CHECK((p.flags & kAudioUnitParameterFlag_CFNameRelease) &&
              CFStringCompareWithOptions(p.cfNameString, CFSTR("Tap ID "), CFRangeMake(0, 7), 0) == kCFCompareEqualTo);
        CFRelease(p.cfNameString);
        CHECK(AudioUnitSetParameter(unit, 0, global, 0, 100000, 0) != noErr && id() == number);
        CHECK(get<Float64>(kAudioUnitProperty_Latency) == 0 && get<Float64>(kAudioUnitProperty_TailTime) == 0);
        CHECK(set(kAudioUnitProperty_MaximumFramesPerSlice, UInt32{0}) != noErr);
        CHECK(set(kAudioUnitProperty_SampleRate, double(NAN), input) != noErr);
        auto f = get<AudioStreamBasicDescription>(kAudioUnitProperty_StreamFormat, input);
        f.mChannelsPerFrame = 1;
        CHECK(set(kAudioUnitProperty_StreamFormat, f, input) == kAudioUnitErr_FormatNotSupported);
        f.mChannelsPerFrame = 2;
        f.mFormatFlags &= ~kAudioFormatFlagIsNonInterleaved;
        CHECK(set(kAudioUnitProperty_StreamFormat, f, output) == kAudioUnitErr_FormatNotSupported);
        CHECK(set(kAudioUnitProperty_HostCallbacks, UInt32{1}) != noErr);
        for (UInt32 i = 0; i < maximum; ++i) {
            source[0][i] = i ? float(i) / maximum : -0.0f;
            source[1][i] = i ? -float(i) / maximum : std::numeric_limits<float>::denorm_min();
        }
        Stereo out{2, {{1, 4, rendered[0]}, {1, 4, rendered[1]}}};
        CHECK(render(out, 1) == kAudioUnitErr_Uninitialized);
        CHECK(!AudioUnitInitialize(unit));
        CHECK(set(kAudioUnitProperty_MaximumFramesPerSlice, maximum) == kAudioUnitErr_Initialized);
        CHECK(render(out, maximum + 1) == kAudioUnitErr_TooManyFramesToProcess);
        CHECK(render(out, 0) != noErr && !pulls);
        CHECK(render(out, 2) != noErr && !pulls);
        CHECK(render(out, 1, 1) != noErr && !pulls);
        out.count = 1;
        CHECK(render(out, 1) != noErr && !pulls);
        out.count = 2;
        failInput = true;
        CHECK(render(out, 1) == -1234);
        failInput = false;
        beat = -0.5;
        for (auto n : {1, 17, 64, 257, 1024, 3}) block(n);
        replace = true;
        block(37);
        block(65, true, true);
        replace = false;
        CHECK(!set(kAudioUnitProperty_BypassEffect, UInt32{1}));
        block(11, false);
        CHECK(!set(kAudioUnitProperty_BypassEffect, UInt32{0}));
        playing = 0;
        block(17);
        playing = 1;
        failTime = true;
        block(17, false);
        failTime = false;
        omitPlaying = true;
        block(17, false);
        omitPlaying = false;
        bpm = 0;
        block(17, false);
        bpm = 97.5;
        beat = NAN;
        block(17, false);
        beat = 100.125;
        stamp.mFlags = 0;
        timeline = NAN;
        block(17, false);
        timeline = 123456;
        block(17);
        callbacks.transportStateProc = nullptr;
        callbacks.transportStateProc2 = transport2;
        CHECK(!set(kAudioUnitProperty_HostCallbacks, callbacks));
        block(17);
        stamp.mFlags = kAudioTimeStampSampleTimeValid;
        callbacks.transportStateProc2 = nullptr;
        CHECK(!set(kAudioUnitProperty_HostCallbacks, callbacks));
        block(17, false);
        callbacks = {};
        CHECK(!AudioUnitSetProperty(unit, kAudioUnitProperty_HostCallbacks, global, 0, nullptr, 0));
        block(17, false);
        CHECK(!AudioUnitUninitialize(unit));
        CHECK(!set(kAudioUnitProperty_InPlaceProcessing, UInt32{0}));
        CHECK(!set(kAudioUnitProperty_MaximumFramesPerSlice, maximum - 1));
        CHECK(!AudioUnitInitialize(unit));
        block(maximum - 1, false, true);
        CHECK(!AudioUnitReset(unit, global, 0) && id() == number);
        CHECK(!AudioUnitSetProperty(unit, kAudioUnitProperty_SetRenderCallback, input, 0, nullptr, 0));
        CHECK(render(out, 1) == kAudioUnitErr_NoConnection);
    }

    void run(unsigned seconds) {
        using namespace std::chrono;
        CHECK(!AudioUnitInitialize(unit));
        std::printf("Tap ID %06u; %u Hz; %.0f BPM; beat 0 in 1 second; %u seconds\n", id(), rate, bpm, seconds);
        std::fflush(stdout);
        auto start = steady_clock::now() + std::chrono::seconds(1);
        const UInt32 end = seconds * rate;
        for (UInt32 sample = 0; sample < end;) {
            std::this_thread::sleep_until(start + nanoseconds(1000000000LL * sample / rate));
            const UInt32 n = std::min(256u, end - sample);
            beat = sample * bpm / (60 * rate);
            for (UInt32 i = 0; i < n; ++i) {
                double phase = (sample + i) * (2 * M_PI / rate);
                source[0][i] = 0.25 * std::sin(220 * phase);
                source[1][i] = 0.25 * std::sin(330 * phase);
            }
            block(n);
            sample += n;
        }
        playing = 0;
        block(256);
        std::this_thread::sleep_for(milliseconds(100));
    }
};
} // namespace

int main(int argc, char** argv) {
    if (argc == 1) {
        Host(false).check();
        Host(true).check();
        std::puts("Kalfa Tap: production and test AUv2 host checks passed");
        return 0;
    }
    char* tail;
    long seconds = std::strtol(argv[1], &tail, 10);
    if (argc != 2 || *tail || seconds < 1 || seconds > 3600) {
        std::fprintf(stderr, "usage: kalfa-tap-host [seconds: 1..3600]\n");
        return 2;
    }
    Host(true).run(seconds);
}
