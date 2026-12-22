.PHONY: check test test-dashboard build build-image run-dashboard build-seo deploy-fenix

check:
	PYO3_USE_ABI3_FORWARD_COMPATIBILITY=1 cargo check

test:
	PYO3_USE_ABI3_FORWARD_COMPATIBILITY=1 cargo test

test-dashboard:
	node dashboard/scripts/test-xss.mjs

build:
	PYO3_USE_ABI3_FORWARD_COMPATIBILITY=1 cargo build --release

build-image:
	podman build -t micelia-cortex:latest -f ../Dockerfile ..

run-dashboard:
	@echo "Para ver el dashboard local, abre file://$(shell pwd)/dashboard/index.html en tu navegador."

build-seo:
	node dashboard/scripts/build-seo-pages.mjs

deploy-fenix:
	ssh fenix "mkdir -p ~/proyectos/micellia"
	rsync -avz --exclude 'target' --exclude '.git' --exclude '.cargo' --exclude '.github' ../ fenix:~/proyectos/micellia/
	ssh fenix "cd ~/proyectos/micellia && podman compose up -d --build"

