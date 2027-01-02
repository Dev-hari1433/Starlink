/* Makes every file behave like the storage of a cheap phone: 100 MB/s, and up
 * to 80 ms for a flush, during which nothing else can be written.
 * It stands in for the disk of this computer, whose own flushes are skipped:
 * they would be added on top, and data in the system's cache survives a kill.
 * Loaded into the program under test with LD_PRELOAD. */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <pthread.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

#define BYTES_PER_SECOND 100e6
#define FLUSH_MS 80

static pthread_mutex_t device = PTHREAD_MUTEX_INITIALIZER;
static double free_at;
static unsigned seed = 7;

static double now(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec + t.tv_nsec / 1e9;
}

static int is_file(int fd) {
  struct stat info;
  return fstat(fd, &info) == 0 && S_ISREG(info.st_mode);
}

/* Occupies the device for so many seconds. */
static void occupy(double seconds) {
  pthread_mutex_lock(&device);
  double start = now();
  /* A sleep that took a little too long does not make the device slower. */
  if (free_at < start - 0.002) free_at = start;
  free_at += seconds;
  double wait = free_at > start ? free_at - start : 0;
  struct timespec t = {(time_t)wait, (long)((wait - (time_t)wait) * 1e9)};
  nanosleep(&t, NULL);
  pthread_mutex_unlock(&device);
}

static double flush_time(void) {
  return (rand_r(&seed) % (FLUSH_MS + 1)) / 1e3;
}

#define REAL(name) __typeof__(&name) real = (__typeof__(&name))dlsym(RTLD_NEXT, #name)

ssize_t pwrite64(int fd, const void *data, size_t len, off64_t at) {
  REAL(pwrite64);
  if (is_file(fd)) occupy(len / BYTES_PER_SECOND);
  return real(fd, data, len, at);
}

ssize_t pwrite(int fd, const void *data, size_t len, off_t at) {
  return pwrite64(fd, data, len, at);
}

int fsync(int fd) {
  REAL(fsync);
  if (!is_file(fd)) return real(fd);
  occupy(flush_time());
  return 0;
}

int fdatasync(int fd) {
  REAL(fdatasync);
  if (!is_file(fd)) return real(fd);
  occupy(flush_time());
  return 0;
}
