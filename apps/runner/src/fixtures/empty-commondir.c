/* Linux-only deterministic gate: hold Git after opening commondir, before its write. */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int open64(const char *path, int flags, ...) {
  int (*real_open)(const char *, int, ...) = dlsym(RTLD_NEXT, "open64");
  mode_t mode = 0;
  if (flags & O_CREAT) {
    va_list args;
    va_start(args, flags);
    mode = va_arg(args, int);
    va_end(args);
  }
  int fd = real_open(path, flags, mode);
  const char *gate = getenv("WOLLIPOG_TEST_COMMONDIR_GATE");
  size_t length = strlen(path);
  int registration = length >= 10 && strcmp(path + length - 10, "/commondir") == 0;
  int checkout = length >= 11 && strcmp(path + length - 11, "/index.lock") == 0;
  if (fd >= 0 && gate && (flags & O_CREAT) && (registration || checkout)) {
    char ready[4096], release[4096];
    snprintf(ready, sizeof(ready), "%s/%sready", gate, checkout ? "checkout-" : "");
    snprintf(release, sizeof(release), "%s/%srelease", gate, checkout ? "checkout-" : "");
    /* Install the reader before announcing the gate. O_RDWR lets this open without a writer;
       the test can then release with O_NONBLOCK, or fail promptly if this Git has died. */
    int in = real_open(release, O_RDWR);
    int out = real_open(ready, O_WRONLY);
    write(out, "1", 1);
    close(out);
    char byte;
    read(in, &byte, 1);
    close(in);
  }
  return fd;
}
