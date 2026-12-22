#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <pthread.h>

static long long now(void) {
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return ts.tv_sec * 1000LL + ts.tv_nsec / 1000000;
}

// EOF on the private pipe also covers an abrupt Electron exit.
static void *watch_parent(void *unused) {
    getchar();
    _exit(0);
}

#ifdef __APPLE__
#include <ApplicationServices/ApplicationServices.h>
#include <IOKit/hidsystem/IOHIDLib.h>

static CFMachPortRef tap;

static CGEventRef clicked(CGEventTapProxy proxy, CGEventType type, CGEventRef event, void *data) {
    if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
        CGEventTapEnable(tap, true);
        return event;
    }
    const char *button;
    if (type == kCGEventLeftMouseDown) button = "left";
    else if (type == kCGEventRightMouseDown) button = "right";
    else if (type == kCGEventOtherMouseDown &&
             CGEventGetIntegerValueField(event, kCGMouseEventButtonNumber) == 2) button = "middle";
    else return event;
    CGPoint p = CGEventGetLocation(event);
    long long age = (long long)(clock_gettime_nsec_np(CLOCK_UPTIME_RAW) - CGEventGetTimestamp(event));
    if (age < 0 || age > 1000000000LL) age = 0;
    printf("%lld %.6f %.6f %s\n", now() - age / 1000000, p.x, p.y, button);
    return event;
}

static int run(const char *mode) {
    if (!strcmp(mode, "request") && !CGPreflightListenEventAccess()) {
        if (IOHIDCheckAccess(kIOHIDRequestTypeListenEvent) == kIOHIDAccessTypeDenied)
            return puts("denied") < 0;
        CGRequestListenEventAccess();
    }
    if (!CGPreflightListenEventAccess()) {
        puts("permission");
        return 0;
    }
    if (strcmp(mode, "start")) return puts("available") < 0;
    CGEventMask mask = CGEventMaskBit(kCGEventLeftMouseDown) |
                       CGEventMaskBit(kCGEventRightMouseDown) | CGEventMaskBit(kCGEventOtherMouseDown);
    tap = CGEventTapCreate(kCGSessionEventTap, kCGTailAppendEventTap,
        kCGEventTapOptionListenOnly, mask, clicked, NULL);
    if (!tap) return 1;
    CFRunLoopSourceRef source = CFMachPortCreateRunLoopSource(NULL, tap, 0);
    CFRunLoopAddSource(CFRunLoopGetCurrent(), source, kCFRunLoopCommonModes);
    puts("ready");
    CFRunLoopRun();
    return 0;
}
#else
#include <X11/Xlib.h>
#include <X11/Xproto.h>
#include <X11/extensions/record.h>

static void clicked(XPointer unused, XRecordInterceptData *record) {
    if (record->category == XRecordStartOfData) puts("ready");
    if (record->category == XRecordFromServer && record->data_len * 4 >= sizeof(xEvent)) {
        const xEvent *e = (const xEvent *)record->data;
        const char *buttons[] = {NULL, "left", "middle", "right"};
        if (e->u.u.type == ButtonPress && e->u.u.detail >= 1 && e->u.u.detail <= 3) {
            printf("%lld %d %d %s\n", now(), e->u.keyButtonPointer.rootX,
                   e->u.keyButtonPointer.rootY, buttons[e->u.u.detail]);
        }
    }
    XRecordFreeData(record);
}

static int run(const char *mode) {
    Display *display = XOpenDisplay(NULL);
    int major, minor;
    if (!display || !XRecordQueryVersion(display, &major, &minor)) return 1;
    if (strcmp(mode, "start")) return puts("available") < 0;
    XRecordRange *range = XRecordAllocRange();
    if (!range) return 1;
    range->device_events.first = range->device_events.last = ButtonPress;
    XRecordClientSpec clients = XRecordAllClients;
    XRecordContext context = XRecordCreateContext(display, 0, &clients, 1, &range, 1);
    return !context || !XRecordEnableContext(display, context, clicked, NULL);
}
#endif

int main(int argc, char **argv) {
    if (argc != 2) return 1;
    setbuf(stdout, NULL);
    if (!strcmp(argv[1], "start")) {
        alarm(86400);
        pthread_t watcher;
        if (pthread_create(&watcher, NULL, watch_parent, NULL)) return 1;
    }
    return run(argv[1]);
}
