SWIFT_MODULE_CACHE := $(abspath .work/swift_modules)

.PHONY: native
native: assets/desktop
SWIFT_SOURCES := $(wildcard native/*.swift)
assets/desktop: $(SWIFT_SOURCES) native/. Makefile scripts/check_stages.py assets/diagnostics.py
	@python3 scripts/check_stages.py
	@mkdir -p "$(SWIFT_MODULE_CACHE)"
	@xcrun swiftc -O -whole-module-optimization -module-cache-path "$(SWIFT_MODULE_CACHE)" $(SWIFT_SOURCES) -o $@

.PHONY: doctor
doctor: native
	@/usr/bin/python3 -B assets/cli.py doctor $(PROVIDER) $(if $(filter 1 true yes,$(JSON)),--json) $(DOCTOR_ARGS)

INSTALL_DIR ?= /Applications
export INSTALL_DIR SIGNING_IDENTITY FORCE
ifdef BUILTIN_ADAPTERS
export BUILTIN_ADAPTERS
endif

.PHONY: build-app install
build-app install:
	python3 scripts/deploy_app.py $@

.PHONY: release release-preview
release:
	python3 scripts/release_app.py

release-preview:
	python3 scripts/release_app.py --signed-only

.PHONY: check publish
check:
	$(MAKE) native
	npm --prefix app run typecheck
	npm --prefix app run build
	npm --prefix app test
	npm --prefix app run test:ui

publish:
	python3 scripts/publish.py

.PHONY: build-site preview-site deploy-site
build-site:
	python3 site/build.py

preview-site: build-site
	python3 -m http.server 8787 --bind 127.0.0.1 --directory site/public

deploy-site: build-site
	wrangler deploy --config site/wrangler.jsonc
