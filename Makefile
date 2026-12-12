.PHONY: wasm web build test run clean

wasm:
	zig build-exe wasm/sim.zig -target wasm32-freestanding -O ReleaseSmall -fno-entry -rdynamic -fstrip -femit-bin=web/public/sim.wasm

web:
	@if [ ! -f web/public/sim.wasm ]; then $(MAKE) wasm; fi
	cd web && pnpm build
	mkdir -p server/internal/web/dist && : > server/internal/web/dist/.gitkeep

build: web
	cd server && CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o ../netdrift ./cmd/netdrift

test:
	cd server && go test -race -v ./...
	cd web && pnpm test

run: build
	./netdrift --addr :8080

clean:
	rm -rf netdrift web/dist server/internal/web/dist
	mkdir -p server/internal/web/dist && : > server/internal/web/dist/.gitkeep
