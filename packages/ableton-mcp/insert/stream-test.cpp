#include "stream.h"

#include <cassert>
#include <cerrno>
#include <cstdio>
#include <cstring>
#include <poll.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>
#include <vector>

namespace {
using kalfa::Stream;

sockaddr_un address(const Stream& stream) {
    assert(stream.id() >= 100000 && stream.id() <= 999999);
    sockaddr_un addr{};
    addr.sun_family = AF_UNIX;
    addr.sun_len = sizeof(addr);
    snprintf(addr.sun_path, sizeof(addr.sun_path), "/tmp/kalfa-%u/tap-%d-%06u.sock",
             getuid(), getpid(), stream.id());
    return addr;
}

#ifdef KALFA_TEST_HOST
int connectTo(const Stream& stream) {
    auto addr = address(stream);
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    assert(fd >= 0);
    int yes = 1;
    assert(setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes)) == 0);
    assert(connect(fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) == 0);
    return fd;
}

bool readable(int fd, int ms) {
    pollfd event{fd, POLLIN, 0};
    int n = poll(&event, 1, ms);
    assert(n >= 0);
    return n > 0;
}

void request(int fd, const char* text) {
    assert(send(fd, text, strlen(text), 0) == ssize_t(strlen(text)));
}

void closed(int fd, bool drain = false) {
    char data[16384];
    for (;;) {
        assert(readable(fd, 1000));
        ssize_t n = recv(fd, data, sizeof(data), 0);
        if (!n || (n < 0 && errno == ECONNRESET)) break;
        assert(n > 0 && drain);
    }
    close(fd);
}

template<class T>
T field(const char* bytes, size_t offset) {
    T value;
    memcpy(&value, bytes + offset, sizeof(value));
    return value;
}

constexpr float left[] = {0.5f, 0.25f, -0.75f};
constexpr float right[] = {-0.25f, 0.75f, -0.5f};

void stopped(Stream& stream) {
    stream.block(left, right, 3, 48000, -2.25, 127.5, -96, false, false);
}

void packet(int fd, uint32_t seq, uint32_t frames, uint32_t flags, const float* l, const float* r) {
    std::vector<char> bytes(48 + 8 * frames);
    size_t pos = 0;
    while (pos < bytes.size()) {
        assert(readable(fd, 1000));
        ssize_t n = recv(fd, bytes.data() + pos, bytes.size() - pos, 0);
        assert(n > 0);
        pos += n;
    }
    const char* b = bytes.data();
    assert(!memcmp(b, "KTP1", 4));
    assert(field<uint32_t>(b, 4) == seq && field<uint32_t>(b, 8) == frames);
    assert(field<uint32_t>(b, 12) == flags);
    assert(field<double>(b, 16) == 48000 && field<double>(b, 24) == -2.25);
    assert(field<double>(b, 32) == 127.5 && field<double>(b, 40) == -96);
    for (size_t i = 0; i < frames; ++i) {
        assert(field<float>(b, 48 + 8 * i) == l[i]);
        assert(field<float>(b, 52 + 8 * i) == r[i]);
    }
}

// No ARM acknowledgement: keep rendering stopped blocks until the first packet arrives.
int start(Stream& stream, uint32_t& seq) {
    stream.block(right, left, 3, 44100, 0, 120, 0, true, true);
    int fd = connectTo(stream);
    request(fd, "AR");
    stream.block(right, left, 3, 44100, 0, 120, 0, true, true);
    assert(!readable(fd, 20));
    request(fd, "M\n");
    for (int i = 0; i < 100 && !readable(fd, 5); ++i) stopped(stream);
    seq = 0;
    do {
        packet(fd, seq++, 3, 0, left, right);
    } while (readable(fd, 20));
    return fd;
}
#endif
}

int main() {
#ifndef KALFA_TEST_HOST
    Stream stream;
    assert(access(address(stream).sun_path, F_OK) == -1 && errno == ENOENT);
    puts("Production build rejected non-Live host");
#else
    char directory[48];
    snprintf(directory, sizeof(directory), "/tmp/kalfa-%u", getuid());
    struct stat info{};
    const bool missing = lstat(directory, &info) && errno == ENOENT;
    sockaddr_un addr;
    int fd;
    {
        Stream stream, other;
        assert(stream.id() != other.id());
        addr = address(stream);
        assert(!lstat(directory, &info) && S_ISDIR(info.st_mode) && info.st_uid == getuid());
        assert((info.st_mode & 07777) == 0700);
        assert(!lstat(addr.sun_path, &info) && S_ISSOCK(info.st_mode));
        for (const char* bad : {"ARM\r\n", "GET\n", "ARM\n!"}) {
            fd = connectTo(stream);
            request(fd, bad);
            closed(fd);
        }
        uint32_t seq;
        fd = start(stream, seq);
        closed(connectTo(stream)); // no second receiver
        std::vector<float> l(4096), r(4096);
        for (size_t i = 0; i < l.size(); ++i) {
            l[i] = float(i) / 4096;
            r[i] = -l[i];
        }
        // Cross the ring boundary, including a header split at wraparound.
        size_t total = seq * 72;
        while (total < 2 * (1 << 20)) {
            size_t remaining = (1 << 20) - total % (1 << 20);
            uint32_t frames = remaining > 80 && remaining <= 4096 * 8 + 80 ? (remaining - 80) / 8 : 4096;
            stream.block(l.data(), r.data(), frames, 48000, -2.25, 127.5, -96, true, true);
            packet(fd, seq++, frames, 3, l.data(), r.data());
            total += 48 + frames * 8;
        }
        stream.block(left, right, 3, 48000, -2.25, 127.5, -96, true, false);
        packet(fd, seq++, 3, 1, left, right);
        stream.block(left, right, 3, 48000, -2.25, 127.5, -96, false, true);
        packet(fd, seq++, 3, 2, left, right);
        close(fd);
        fd = start(stream, seq); // fresh sequence after receiver disconnect
        request(fd, "ARM\n");
        closed(fd);
        fd = start(stream, seq);
        stream.block(nullptr, right, 3, 48000, 0, 120, 0, true, true);
        closed(fd);
        fd = start(stream, seq);
        // A stalled receiver must get EOF, not a gap followed by new blocks.
        for (int i = 0; i < 512; ++i)
            stream.block(l.data(), r.data(), 4096, 48000, 0, 120, 0, true, true);
        closed(fd, true);
#ifdef KALFA_TEST_TIMEOUT
        fd = start(stream, seq);
        assert(!readable(fd, 99000));
        assert(readable(fd, 2000));
        closed(fd);
#endif
        fd = start(stream, seq);
    }
    closed(fd); // teardown while armed
    assert(lstat(addr.sun_path, &info) && errno == ENOENT);
    if (missing) rmdir(directory);
    puts("KTP1 synthetic socket tests passed");
#endif
}
