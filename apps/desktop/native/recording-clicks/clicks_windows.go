package main

import (
	"fmt"
	"os"
	"runtime"
	"syscall"
	"time"
	"unsafe"
)

type click struct {
	at     int64
	x, y   int32
	button string
}

func main() {
	if len(os.Args) != 2 {
		os.Exit(1)
	}
	if os.Args[1] != "start" {
		fmt.Println("available")
		return
	}
	runtime.LockOSThread()
	user := syscall.NewLazyDLL("user32.dll")
	next := user.NewProc("CallNextHookEx")
	ticks := syscall.NewLazyDLL("kernel32.dll").NewProc("GetTickCount64")
	user.NewProc("SetProcessDpiAwarenessContext").Call(^uintptr(3)) // per-monitor v2
	next.MustFind()
	ticks.MustFind()
	events := make(chan click, 256)
	hook := syscall.NewCallback(func(code, message, data uintptr) uintptr {
		if code == 0 {
			var button string
			switch message {
			case 0x201:
				button = "left"
			case 0x204:
				button = "right"
			case 0x207:
				button = "middle"
			}
			if button != "" {
				p := (*struct {
					x, y                    int32
					mouseData, flags, stamp uint32
				})(unsafe.Pointer(data))
				tick, _, _ := ticks.Call()
				select {
				case events <- click{time.Now().UnixMilli() - int64(int32(uint32(tick)-p.stamp)), p.x, p.y, button}:
				default:
				}
			}
		}
		result, _, _ := next.Call(0, code, message, data)
		return result
	})
	handle, _, _ := user.NewProc("SetWindowsHookExW").Call(14, hook, 0, 0) // WH_MOUSE_LL
	if handle == 0 {
		os.Exit(1)
	}
	defer user.NewProc("UnhookWindowsHookEx").Call(handle)
	time.AfterFunc(6*time.Minute, func() { os.Exit(0) })
	go func() { os.Stdin.Read(make([]byte, 1)); os.Exit(0) }()
	fmt.Println("ready")
	go func() {
		for e := range events {
			fmt.Println(e.at, e.x, e.y, e.button)
		}
	}()
	var msg [6]uintptr
	get := user.NewProc("GetMessageW")
	for {
		result, _, _ := get.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(result) <= 0 {
			return
		}
	}
}
