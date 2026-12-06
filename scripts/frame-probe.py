"""短时显示 X11 测试窗口，保持原窗口焦点，通过标准输出报告生成的帧。"""
import ctypes as C
import json
import signal
import sys
import time


def report(**data):
    print(json.dumps(data), flush=True)


def main():
    options = json.loads(sys.stdin.readline())
    duration = min(60, max(1, float(options['seconds'])))
    target = min(120, max(1, float(options['targetFps'])))
    x11 = C.CDLL('libX11.so.6')
    ptr, ulong, integer = C.c_void_p, C.c_ulong, C.c_int

    def bind(name, result, arguments):
        function = getattr(x11, name)
        function.restype, function.argtypes = result, arguments
        return function

    open_display = bind('XOpenDisplay', ptr, [C.c_char_p])
    root_window = bind('XDefaultRootWindow', ulong, [ptr])
    default_screen = bind('XDefaultScreen', integer, [ptr])
    display_width = bind('XDisplayWidth', integer, [ptr, integer])
    display_height = bind('XDisplayHeight', integer, [ptr, integer])
    default_depth = bind('XDefaultDepth', integer, [ptr, integer])
    create_window = bind('XCreateSimpleWindow', ulong, [ptr, ulong, integer, integer, C.c_uint, C.c_uint, C.c_uint, ulong, ulong])

    class Attributes(C.Structure):
        _fields_ = [('background_pixmap', ulong), ('background_pixel', ulong), ('border_pixmap', ulong),
                    ('border_pixel', ulong), ('bit_gravity', integer), ('win_gravity', integer),
                    ('backing_store', integer), ('backing_planes', ulong), ('backing_pixel', ulong),
                    ('save_under', integer), ('event_mask', C.c_long), ('do_not_propagate_mask', C.c_long),
                    ('override_redirect', integer), ('colormap', ulong), ('cursor', ulong)]

    change = bind('XChangeWindowAttributes', integer, [ptr, ulong, ulong, C.POINTER(Attributes)])
    map_window = bind('XMapRaised', integer, [ptr, ulong])
    create_gc = bind('XCreateGC', ptr, [ptr, ulong, ulong, ptr])
    free_gc = bind('XFreeGC', integer, [ptr, ptr])
    create_pixmap = bind('XCreatePixmap', ulong, [ptr, ulong, C.c_uint, C.c_uint, C.c_uint])
    free_pixmap = bind('XFreePixmap', integer, [ptr, ulong])
    copy_area = bind('XCopyArea', integer, [ptr, ulong, ulong, ptr, integer, integer, C.c_uint, C.c_uint, integer, integer])
    foreground = bind('XSetForeground', integer, [ptr, ptr, ulong])
    fill = bind('XFillRectangle', integer, [ptr, ulong, ptr, integer, integer, C.c_uint, C.c_uint])
    text = bind('XDrawString', integer, [ptr, ulong, ptr, integer, integer, C.c_char_p, integer])
    sync = bind('XSync', integer, [ptr, integer])
    destroy = bind('XDestroyWindow', integer, [ptr, ulong])
    close = bind('XCloseDisplay', integer, [ptr])
    display = open_display(None)
    if not display:
        raise RuntimeError('Cannot open X11 display')
    window, gc, buffer = None, None, None
    try:
        screen = default_screen(display)
        width, height = display_width(display, screen), display_height(display, screen)
        if width != options['expectedWidth'] or height != options['expectedHeight'] or width < 400 or height < 260:
            raise RuntimeError('Test requires matching, unscaled desktop and X11 root dimensions')
        left, top = ((width - 352) // 32) * 32, 64
        window = create_window(display, root_window(display), left, top, 320, 176, 0, 0, 0)
        attributes = Attributes()
        attributes.override_redirect = 1
        change(display, window, 1 << 9, C.byref(attributes))
        map_window(display, window)
        gc = create_gc(display, window, 0, None)
        buffer = create_pixmap(display, window, 320, 176, default_depth(display, screen))
        sync(display, 0)
        running = [True]
        for sig in [signal.SIGTERM, signal.SIGINT]:
            signal.signal(sig, lambda *_: running.__setitem__(0, False))
        report(type='ready', marker={'x': left + 32, 'y': top + 64, 'size': 32})
        started = sample_at = time.monotonic()
        frames, sample_frames, fps = 0, 0, 0.0
        while running[0] and time.monotonic() - started < duration:
            foreground(display, gc, 0x16352C)
            fill(display, buffer, gc, 0, 0, 320, 176)
            foreground(display, gc, 0x73D6AC)
            fill(display, buffer, gc, 88 + (frames % 200), 64, 12, 64)
            gray = (frames & 255) ^ ((frames & 255) >> 1)
            for bit in range(16):
                white = (gray >> (bit % 8)) & 1
                if bit >= 8:
                    white ^= 1
                foreground(display, gc, 0xFFFFFF if white else 0x000000)
                fill(display, buffer, gc, 32 + (bit % 4) * 8, 64 + (bit // 4) * 8, 8, 8)
            foreground(display, gc, 0xFFFFFF)
            for y, label in [(26, 'DESKTOP FRAME TEST'), (46, f'Generated: {fps:.1f} FPS'),
                             (151, f'Auto close: {duration:g}s | No input injected')]:
                encoded = label.encode('ascii')
                text(display, buffer, gc, 16, y, encoded, len(encoded))
            # 用一次 X 操作绘制整个标记，避免采集到未画完的图案。
            copy_area(display, buffer, window, gc, 0, 0, 320, 176, 0, 0)
            sync(display, 0)
            frames += 1
            now = time.monotonic()
            if now - sample_at >= 1:
                fps = (frames - sample_frames) / (now - sample_at)
                report(type='sample', fps=fps, averageFps=frames / (now - started), frames=frames)
                sample_at, sample_frames = now, frames
            # 跳过已错过的绘制时刻，避免为追赶进度而连续绘制多帧。
            next_tick = started + (int((time.monotonic() - started) * target) + 1) / target
            time.sleep(max(0, next_tick - time.monotonic()))
        elapsed = time.monotonic() - started
        report(type='complete', fps=frames / elapsed, averageFps=frames / elapsed, frames=frames)
    finally:
        if gc:
            free_gc(display, gc)
        if buffer:
            free_pixmap(display, buffer)
        if window:
            destroy(display, window)
            sync(display, 0)
        close(display)


if __name__ == '__main__':
    main()
