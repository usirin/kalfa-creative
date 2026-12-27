#pragma once
#include <cstdint>

namespace kalfa {
class Stream {
public:
    Stream();
    ~Stream();
    Stream(const Stream&) = delete;
    Stream& operator=(const Stream&) = delete;
    uint32_t id() const noexcept;
    void block(const float* l, const float* r, uint32_t frames, double rate, double beat,
               double bpm, double sampleTime, bool playing, bool valid) noexcept;
private:
    struct Impl;
    Impl* impl;
};
}
