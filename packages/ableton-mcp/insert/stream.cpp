#include "stream.h"

#include <CoreFoundation/CoreFoundation.h>
#include <algorithm>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

namespace kalfa {
namespace {
using Clock = std::chrono::steady_clock;
using namespace std::chrono_literals;

bool authorizedHost() {
#ifdef KALFA_TEST_HOST
    return true;
#else
    CFBundleRef bundle = CFBundleGetMainBundle();
    CFStringRef name = bundle ? CFBundleGetIdentifier(bundle) : nullptr;
    return name && CFEqual(name, CFSTR("com.ableton.live"));
#endif
}

bool configure(int fd) {
    int yes = 1;
    return fcntl(fd, F_SETFD, FD_CLOEXEC) == 0 && fcntl(fd, F_SETFL, O_NONBLOCK) == 0 &&
           setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes)) == 0;
}

bool retry() {
    return errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR;
}

// The supported macOS architectures use little-endian IEEE-754 values.
struct Header {
    char magic[4];
    uint32_t sequence, frames, flags;
    double rate, beat, bpm, sampleTime;
};
static_assert(__BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__ && sizeof(Header) == 48 && sizeof(float) == 4);
static_assert(std::atomic<uint64_t>::is_always_lock_free && std::atomic<bool>::is_always_lock_free);
}

struct Stream::Impl {
    uint32_t number = 100000 + arc4random_uniform(900000);
    sockaddr_un address{};
    struct stat bound{};
    int listener = -1;
    pthread_t worker{};
    std::atomic<bool> stopping{false};

    // Only the render callback publishes bytes. The worker frees them only after send().
    static constexpr size_t capacity = 1 << 20;
    char ring[capacity]{};
    std::atomic<uint64_t> published{0}, consumed{0};
    uint32_t sequence = 0;
    std::atomic<uint64_t> session{0};
    std::atomic<bool> writing{false};
    uint64_t generation = 0;

    bool openListener() {
        if (!authorizedHost() || getuid() != geteuid()) return false;
        char directory[48];
        snprintf(directory, sizeof(directory), "/tmp/kalfa-%u", getuid());
        if (mkdir(directory, 0700) && errno != EEXIST) return false;
        struct stat info{};
        if (lstat(directory, &info) || !S_ISDIR(info.st_mode) || info.st_uid != getuid() ||
            (info.st_mode & 07777) != 0700) return false;

        listener = socket(AF_UNIX, SOCK_STREAM, 0);
        if (listener < 0 || !configure(listener)) return false;
        address.sun_family = AF_UNIX;
        address.sun_len = sizeof(address);
        for (int attempt = 0; attempt < 8; ++attempt) {
            if (attempt) number = 100000 + arc4random_uniform(900000);
            snprintf(address.sun_path, sizeof(address.sun_path), "%s/tap-%d-%u.sock", directory, getpid(), number);
            // Never unlink a pre-existing entry, including a stale socket.
            if (bind(listener, reinterpret_cast<sockaddr*>(&address), sizeof(address)) == 0) {
                return lstat(address.sun_path, &bound) == 0 && S_ISSOCK(bound.st_mode) &&
                       bound.st_uid == getuid() && listen(listener, 1) == 0;
            }
            if (errno != EADDRINUSE) return false;
        }
        return false;
    }

    void closeListener() {
        if (listener < 0) return;
        struct stat current{};
        if (S_ISSOCK(bound.st_mode) && lstat(address.sun_path, &current) == 0 &&
            current.st_dev == bound.st_dev && current.st_ino == bound.st_ino) unlink(address.sun_path);
        close(listener);
        listener = -1;
    }

    Impl() {
        if (!openListener() || pthread_create(&worker, nullptr, [](void* ptr) -> void* {
                static_cast<Impl*>(ptr)->run();
                return nullptr;
            }, this) != 0) closeListener();
    }

    ~Impl() {
        if (listener < 0) return;
        stopping.store(true);
        pthread_join(worker, nullptr);
        closeListener();
    }

    void detach() {
        session.store(0);
        while (writing.load()) usleep(100);
        if (published.load()) memset(ring, 0, sizeof(ring));
        consumed.store(0);
        published.store(0);
        sequence = 0;
    }

    void serve(int client) {
        uid_t uid;
        gid_t gid;
        if (!configure(client) || getpeereid(client, &uid, &gid) || uid != getuid()) return;
        constexpr char arm[] = "ARM\n";
        constexpr size_t armSize = sizeof(arm) - 1;
        size_t matched = 0;
        auto deadline = Clock::now() + 5s;
        while (!stopping.load() && Clock::now() < deadline) {
            const bool armed = matched == armSize;
            if (armed && !session.load()) return;
            const uint64_t pos = consumed.load();
            const size_t pending = published.load() - pos;
            pollfd fds[] = {{client, POLLIN, 0}, {listener, POLLIN, 0}};
            if (pending) fds[0].events |= POLLOUT;
            int ready = poll(fds, 2, armed && !pending ? 2 : 20);
            if (ready < 0) {
                if (errno == EINTR) continue;
                return;
            }
            if (fds[0].revents & (POLLERR | POLLHUP | POLLNVAL)) return;
            if (fds[0].revents & POLLIN) {
                char request[armSize + 1];
                ssize_t n = recv(client, request, sizeof(request), 0);
                if (n < 0 && retry()) continue;
                if (n <= 0 || size_t(n) > armSize - matched || memcmp(request, arm + matched, n)) return;
                matched += n;
                if (matched == armSize) {
                    deadline = Clock::now() + 100s;
                    session.store(++generation);
                }
            }
            if (fds[1].revents & POLLIN) {
                int extra = accept(listener, nullptr, nullptr);
                if (extra >= 0) close(extra);
            }
            if (fds[0].revents & POLLOUT) {
                if (!session.load() || Clock::now() >= deadline) return;
                size_t offset = pos % capacity;
                ssize_t n = send(client, ring + offset, std::min(pending, capacity - offset), 0);
                if (n < 0 && retry()) continue;
                if (n <= 0) return;
                consumed.store(pos + n);
            }
        }
    }

    void run() {
        while (!stopping.load()) {
            pollfd fd{listener, POLLIN, 0};
            int ready = poll(&fd, 1, 20);
            if (!ready || (ready < 0 && errno == EINTR)) continue;
            if (ready < 0 || !(fd.revents & POLLIN)) return;
            int client = accept(listener, nullptr, nullptr);
            if (client < 0) {
                if (retry() || errno == ECONNABORTED) continue;
                return;
            }
            serve(client);
            detach();
            close(client);
        }
    }
};

Stream::Stream() : impl(new Impl) {}
Stream::~Stream() { delete impl; }
uint32_t Stream::id() const noexcept { return impl->number; }

void Stream::block(const float* l, const float* r, uint32_t frames, double rate, double beat,
                   double bpm, double sampleTime, bool playing, bool valid) noexcept {
    auto& s = *impl;
    uint64_t token = s.session.load();
    if (!token) return;
    // Never wait on a concurrent callback. Fail that capture rather than drop a block.
    if (s.writing.exchange(true)) {
        s.session.compare_exchange_strong(token, 0);
        return;
    }
    // A callback paused before acquiring writing must not enter a later capture.
    if (s.session.load() == token) {
        const uint64_t start = s.published.load();
        const size_t bytes = sizeof(Header) + size_t(frames) * 8;
        if (!l || !r || !frames || bytes > s.capacity - (start - s.consumed.load())) {
            s.session.store(0);
        } else {
            Header header{{'K','T','P','1'}, s.sequence++, frames, uint32_t(playing) | (uint32_t(valid) << 1),
                          rate, beat, bpm, sampleTime};
            const size_t offset = start % s.capacity;
            const size_t first = std::min(sizeof(header), s.capacity - offset);
            memcpy(s.ring + offset, &header, first);
            memcpy(s.ring, reinterpret_cast<const char*>(&header) + first, sizeof(header) - first);
            // Header, stereo frames and capacity are all multiples of eight, so a pair never straddles the end.
            for (uint32_t i = 0; i < frames; ++i) {
                const float pair[] = {l[i], r[i]};
                memcpy(s.ring + (start + sizeof(header) + 8 * i) % s.capacity, pair, sizeof(pair));
            }
            s.published.store(start + bytes);
        }
    }
    s.writing.store(false);
}
}
