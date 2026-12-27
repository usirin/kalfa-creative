#pragma once

struct Timing {
    double beat, bpm, sample;
    bool playing, valid;
};

#ifdef KALFA_TEST_HOST
struct TestBlock {
    Timing time;
    double rate;
    unsigned frames;
    bool silent;
};
#endif
