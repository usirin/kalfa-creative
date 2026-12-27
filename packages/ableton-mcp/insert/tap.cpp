#include <AudioToolbox/AudioToolbox.h>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <memory>
#include "stream.h"
#include "timing.h"

#define EXPORT extern "C" __attribute__((visibility("default")))
#ifdef KALFA_TEST_HOST
// Only the single-threaded synthetic host can inspect the timing delivered to Stream.
static TestBlock lastBlock;
EXPORT const TestBlock* KalfaTestBlock() { return &lastBlock; }
#endif

namespace {
constexpr auto global = kAudioUnitScope_Global;
constexpr auto input = kAudioUnitScope_Input;
constexpr auto output = kAudioUnitScope_Output;
constexpr auto badValue = kAudioUnitErr_InvalidPropertyValue;
constexpr auto busy = kAudioUnitErr_CannotDoInCurrentContext;
constexpr auto flags = kAudioFormatFlagsNativeFloatPacked | kAudioFormatFlagIsNonInterleaved;

Timing queryTime(const HostCallbackInfo& host, const AudioTimeStamp& stamp) {
    double beat = NAN, bpm = NAN, sample = NAN;
    Boolean playing = 0xff; // Detect success without an answer.
    void* data = host.hostUserData;
    const bool musical = host.beatAndTempoProc && !host.beatAndTempoProc(data, &beat, &bpm);
    if ((stamp.mFlags & kAudioTimeStampSampleTimeValid) && std::isfinite(stamp.mSampleTime))
        sample = stamp.mSampleTime;
    // Prefer the render timestamp. Only require a transport timeline when it is absent.
    double* requested = std::isfinite(sample) ? nullptr : &sample;
    OSStatus err = busy;
    if (host.transportStateProc2)
        err = host.transportStateProc2(data, &playing, nullptr, nullptr, requested, nullptr, nullptr, nullptr);
    else if (host.transportStateProc)
        err = host.transportStateProc(data, &playing, nullptr, requested, nullptr, nullptr, nullptr);
    const bool valid = musical && !err && playing <= 1 && std::isfinite(beat) &&
                       std::isfinite(bpm) && bpm > 0 && std::isfinite(sample);
    return {beat, bpm, sample, playing == 1, valid};
}

AudioComponentMethod lookup(SInt16 selector);
OSStatus open(void*, AudioComponentInstance);
OSStatus close(void*);

struct Tap : AudioComponentPlugInInterface {
    Tap() : AudioComponentPlugInInterface{open, close, lookup, nullptr} {}
    kalfa::Stream stream;
    AudioStreamBasicDescription format{44100, kAudioFormatLinearPCM, flags, 4, 1, 4, 2, 32, 0};
    UInt32 maxFrames = 4096;
    // Start each AU-owned plane on a 16-byte boundary even for odd slice sizes.
    UInt32 stride() const { return (maxFrames + 3) & ~3u; }
    std::unique_ptr<float[]> scratch;
    std::atomic<UInt32> bypass{0};
    UInt32 inPlace = 1;
    HostCallbackInfo host{};
    AURenderCallbackStruct source{};
    AudioUnitConnection connection{};
    std::atomic_flag active = ATOMIC_FLAG_INIT;
};
Tap& tap(void* self) { return *static_cast<Tap*>(static_cast<AudioComponentPlugInInterface*>(self)); }
OSStatus open(void*, AudioComponentInstance) { return noErr; }
OSStatus close(void* self) { delete &tap(self); return noErr; }

// Never wait on the audio thread. Reconfiguration and rendering are exclusive;
// bypass is independent so that a host can toggle it during playback.
struct Use {
    Tap& unit;
    bool acquired = !unit.active.test_and_set(std::memory_order_acquire);
    ~Use() { if (acquired) unit.active.clear(std::memory_order_release); }
};

OSStatus initialize(void* self) {
    Tap& t = tap(self);
    Use use{t};
    if (!use.acquired) return busy;
    // Two output planes, two for non-in-place pulls, and one immutable silence plane.
    if (!t.scratch) t.scratch.reset(new (std::nothrow) float[5 * t.stride()]{});
    return t.scratch ? noErr : kAudioUnitErr_FailedInitialization;
}
OSStatus uninitialize(void* self) {
    Tap& t = tap(self);
    Use use{t};
    if (!use.acquired) return busy;
    t.scratch.reset();
    return noErr;
}
OSStatus reset(void*, UInt32 scope, UInt32 element) {
    if (scope != global && scope != input && scope != output) return kAudioUnitErr_InvalidScope;
    return element ? kAudioUnitErr_InvalidElement : noErr;
}

OSStatus info(void*, UInt32 id, UInt32 scope, UInt32 element, UInt32* size, Boolean* writable) {
    if (element) return kAudioUnitErr_InvalidElement;
    const bool io = scope == input || scope == output;
    const bool any = io || scope == global;
    auto property = [&](bool supported, UInt32 bytes, bool write = false) -> OSStatus {
        if (!supported) return kAudioUnitErr_InvalidScope;
        if (size) *size = bytes;
        if (writable) *writable = write;
        return noErr;
    };
    switch (id) {
        case kAudioUnitProperty_ElementCount: return property(any, sizeof(UInt32));
        case kAudioUnitProperty_ParameterList: return property(any, io ? 0 : sizeof(AudioUnitParameterID));
        case kAudioUnitProperty_ParameterInfo: return property(scope == global, sizeof(AudioUnitParameterInfo));
        case kAudioUnitProperty_SampleRate: return property(io, sizeof(Float64), true);
        case kAudioUnitProperty_StreamFormat: return property(io, sizeof(AudioStreamBasicDescription), true);
        case kAudioUnitProperty_MakeConnection: return property(scope == input, sizeof(AudioUnitConnection), true);
        case kAudioUnitProperty_SetRenderCallback: return property(scope == input, sizeof(AURenderCallbackStruct), true);
        case kAudioUnitProperty_HostCallbacks: return property(scope == global, sizeof(HostCallbackInfo), true);
        case kAudioUnitProperty_SupportedNumChannels: return property(scope == global, sizeof(AUChannelInfo));
        case kAudioUnitProperty_Latency:
        case kAudioUnitProperty_TailTime: return property(scope == global, sizeof(Float64));
        case kAudioUnitProperty_MaximumFramesPerSlice:
        case kAudioUnitProperty_BypassEffect:
        case kAudioUnitProperty_InPlaceProcessing: return property(scope == global, sizeof(UInt32), true);
        default: return kAudioUnitErr_InvalidProperty;
    }
}

OSStatus get(void* self, UInt32 id, UInt32 scope, UInt32 element, void* data, UInt32* size) {
    UInt32 bytes;
    if (auto err = info(self, id, scope, element, &bytes, nullptr)) return err;
    if (!size || *size < bytes || (!data && bytes)) return kAudio_ParamError;
    *size = bytes;
    if (!bytes) return noErr;
    auto put = [data](const auto& value) { std::memcpy(data, &value, sizeof(value)); };
    Tap& t = tap(self);
    switch (id) {
        case kAudioUnitProperty_ElementCount: put(UInt32{1}); break;
        case kAudioUnitProperty_ParameterList: put(AudioUnitParameterID{0}); break;
        case kAudioUnitProperty_ParameterInfo: {
            AudioUnitParameterInfo p{};
            std::snprintf(p.name, sizeof(p.name), "Tap ID %06u", t.stream.id());
            p.unit = kAudioUnitParameterUnit_Indexed;
            p.cfNameString = CFStringCreateWithCString(nullptr, p.name, kCFStringEncodingASCII);
            if (!p.cfNameString) return kAudio_MemFullError;
            p.flags = kAudioUnitParameterFlag_IsReadable | kAudioUnitParameterFlag_OmitFromPresets |
                      kAudioUnitParameterFlag_HasCFNameString | kAudioUnitParameterFlag_CFNameRelease;
            p.minValue = 100000;
            p.maxValue = 999999;
            p.defaultValue = t.stream.id();
            put(p);
            break;
        }
        case kAudioUnitProperty_SampleRate: put(t.format.mSampleRate); break;
        case kAudioUnitProperty_StreamFormat: put(t.format); break;
        case kAudioUnitProperty_SupportedNumChannels: put(AUChannelInfo{2, 2}); break;
        case kAudioUnitProperty_Latency:
        case kAudioUnitProperty_TailTime: put(Float64{0}); break;
        case kAudioUnitProperty_MaximumFramesPerSlice: put(t.maxFrames); break;
        case kAudioUnitProperty_BypassEffect: put(t.bypass.load()); break;
        case kAudioUnitProperty_InPlaceProcessing: put(t.inPlace); break;
        default: return kAudioUnitErr_InvalidProperty; // write-only properties
    }
    return noErr;
}

template<class T> T read(const void* data) {
    T value;
    std::memcpy(&value, data, sizeof(value));
    return value;
}
OSStatus set(void* self, UInt32 id, UInt32 scope, UInt32 element, const void* data, UInt32 size) {
    UInt32 bytes;
    Boolean writable;
    if (auto err = info(self, id, scope, element, &bytes, &writable)) return err;
    if (!writable) return kAudioUnitErr_PropertyNotWritable;
    const bool legacy = id == kAudioUnitProperty_HostCallbacks && size == offsetof(HostCallbackInfo, transportStateProc2);
    const bool remove = !data && !size && (id == kAudioUnitProperty_HostCallbacks ||
        id == kAudioUnitProperty_SetRenderCallback || id == kAudioUnitProperty_MakeConnection);
    if (!remove && (!data || (size != bytes && !legacy))) return badValue;
    Tap& t = tap(self);
    if (id == kAudioUnitProperty_BypassEffect) {
        t.bypass.store(read<UInt32>(data) != 0);
        return noErr;
    }
    Use use{t};
    if (!use.acquired) return busy;
    switch (id) {
        case kAudioUnitProperty_HostCallbacks:
            t.host = {};
            if (!remove) std::memcpy(&t.host, data, size);
            return noErr;
        case kAudioUnitProperty_SetRenderCallback:
            t.connection = {};
            t.source = remove ? AURenderCallbackStruct{} : read<AURenderCallbackStruct>(data);
            return noErr;
        case kAudioUnitProperty_MakeConnection: {
            auto c = remove ? AudioUnitConnection{} : read<AudioUnitConnection>(data);
            if (c.destInputNumber) return kAudioUnitErr_InvalidElement;
            t.source = {};
            t.connection = c;
            return noErr;
        }
    }
    if (t.scratch) return kAudioUnitErr_Initialized;
    switch (id) {
        case kAudioUnitProperty_MaximumFramesPerSlice: {
            auto n = read<UInt32>(data);
            if (!n || n > 1048576) return badValue;
            t.maxFrames = n;
            break;
        }
        case kAudioUnitProperty_InPlaceProcessing: t.inPlace = read<UInt32>(data) != 0; break;
        case kAudioUnitProperty_StreamFormat:
        case kAudioUnitProperty_SampleRate: {
            auto f = t.format;
            if (id == kAudioUnitProperty_SampleRate) f.mSampleRate = read<Float64>(data);
            else f = read<AudioStreamBasicDescription>(data);
            if (!std::isfinite(f.mSampleRate) || f.mSampleRate <= 0 || f.mFormatID != kAudioFormatLinearPCM ||
                (f.mFormatFlags & ~kAudioFormatFlagIsNonMixable) != flags || f.mChannelsPerFrame != 2 ||
                f.mBytesPerFrame != 4 || f.mBitsPerChannel != 32 || f.mFramesPerPacket != 1 || f.mBytesPerPacket != 4)
                return kAudioUnitErr_FormatNotSupported;
            t.format = f; // No converter: both buses share one format.
            break;
        }
        default: return kAudioUnitErr_InvalidProperty;
    }
    return noErr;
}
OSStatus parameter(void* self, UInt32 id, UInt32 scope, UInt32 element, Float32* value) {
    if (id || scope != global || element) return kAudioUnitErr_InvalidParameter;
    if (!value) return kAudio_ParamError;
    *value = tap(self).stream.id();
    return noErr;
}
OSStatus setParameter(void*, UInt32, UInt32, UInt32, Float32, UInt32) {
    return kAudioUnitErr_InvalidParameter;
}

struct Stereo { UInt32 count; AudioBuffer channels[2]; };
OSStatus render(void* self, AudioUnitRenderActionFlags* action, const AudioTimeStamp* stamp,
                UInt32 bus, UInt32 frames, AudioBufferList* out) {
    Tap& t = tap(self);
    Use use{t};
    if (!use.acquired) return busy;
    if (!t.scratch) return kAudioUnitErr_Uninitialized;
    if (bus) return kAudioUnitErr_InvalidElement;
    if (frames > t.maxFrames) return kAudioUnitErr_TooManyFramesToProcess;
    if (!stamp || !out || !frames || out->mNumberBuffers != 2) return kAudio_ParamError;
    const UInt32 bytes = frames * sizeof(float);
    auto* dst = out->mBuffers;
    if (dst[0].mData && dst[0].mData == dst[1].mData) return kAudio_ParamError;
    Stereo pull{2, {}};
    for (unsigned i = 0; i < 2; ++i) {
        if (dst[i].mNumberChannels != 1 || (dst[i].mData && dst[i].mDataByteSize < bytes))
            return kAudio_ParamError;
        if (!dst[i].mData) dst[i].mData = t.scratch.get() + i * t.stride();
        pull.channels[i] = {1, bytes, t.inPlace ? dst[i].mData : t.scratch.get() + (2 + i) * t.stride()};
    }
    auto time = queryTime(t.host, *stamp);
    AudioUnitRenderActionFlags local = 0;
    if (!action) action = &local;
    auto* list = reinterpret_cast<AudioBufferList*>(&pull);
    OSStatus err = kAudioUnitErr_NoConnection;
    if (t.source.inputProc)
        err = t.source.inputProc(t.source.inputProcRefCon, action, stamp, 0, frames, list);
    else if (t.connection.sourceAudioUnit)
        err = AudioUnitRender(t.connection.sourceAudioUnit, action, stamp, t.connection.sourceOutputNumber, frames, list);
    if (err) return err;
    if (pull.count != 2) return kAudio_ParamError;
    for (unsigned i = 0; i < 2; ++i) {
        auto& src = pull.channels[i];
        if (!src.mData || src.mNumberChannels != 1 || src.mDataByteSize < bytes) return kAudio_ParamError;
        if (src.mData != dst[i].mData) std::memmove(dst[i].mData, src.mData, bytes);
        dst[i].mDataByteSize = bytes;
    }
    if (t.bypass.load()) time.valid = false;
    // Send the state transition, not the host's audio, when capture is unsafe.
    const float* silence = t.scratch.get() + 4 * t.stride();
    const bool capture = time.valid && time.playing;
    const auto* l = capture ? static_cast<const float*>(dst[0].mData) : silence;
    const auto* r = capture ? static_cast<const float*>(dst[1].mData) : silence;
    t.stream.block(l, r, frames, t.format.mSampleRate, time.beat, time.bpm, time.sample, time.playing, time.valid);
#ifdef KALFA_TEST_HOST
    lastBlock = {time, t.format.mSampleRate, frames,
                 !std::memcmp(l, silence, bytes) && !std::memcmp(r, silence, bytes)};
#endif
    return noErr;
}

AudioComponentMethod lookup(SInt16 selector) {
    // Check the ABI of each method against the SDK before erasing its signature.
#define METHOD(name, fn) case kAudioUnit##name##Select: \
    return reinterpret_cast<AudioComponentMethod>(static_cast<AudioUnit##name##Proc>(fn))
    switch (selector) {
        METHOD(Initialize, initialize);
        METHOD(Uninitialize, uninitialize);
        METHOD(Reset, reset);
        METHOD(GetPropertyInfo, info);
        METHOD(GetProperty, get);
        METHOD(SetProperty, set);
        METHOD(GetParameter, parameter);
        METHOD(SetParameter, setParameter);
        METHOD(Render, render);
        default: return nullptr;
    }
#undef METHOD
}
} // namespace

EXPORT AudioComponentPlugInInterface* KalfaTapFactory(const AudioComponentDescription*) {
    try { return new Tap; }
    catch (...) { return nullptr; }
}
