FROM mcr.microsoft.com/playwright:v1.61.1-noble

WORKDIR /app

# Trust the void42 private CA so `npm ci` can reach nexus.void42.internal
# (the npm mirror) via HTTPS without cert errors.
COPY void42-ca.crt /usr/local/share/ca-certificates/void42-ca.crt
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && \
    update-ca-certificates && rm -rf /var/lib/apt/lists/*
ENV NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/void42-ca.crt

COPY package.json package-lock.json ./
RUN npm ci

# global-setup imports sweep-leftovers.js: a module it loads that is not
# copied here kills the suite before its first test (promote 23527).
COPY playwright.config.js eslint.config.js global-setup.js sweep-leftovers.js ./
COPY tests/ tests/
COPY docs/ docs/
# The scheduled DAST scan runs from this image (dast/scheduled-scan.sh),
# so it needs the scan script, the parser and the ignore list.
COPY dast/ dast/
# Upload fixtures. Missing here meant STORY-UPLOAD-SEC-* passed on a
# developer checkout and failed only inside the image, where
# fs.readFile(fixtures/uploads/...) has nothing to read — which is
# exactly the run that gates promotion.
COPY fixtures/ fixtures/

# kubectl + pyyaml for the scheduled DAST scan: the scan publishes its
# verdict into a ConfigMap that the prod-release gate reads, and the
# parser applies dast-ignore.yaml. Pinned to the cluster's minor version.
# python3-yaml from apt, not pip: this base image ships python3 with no
# pip at all, so `pip install pyyaml` fails and so does the `|| pip`
# fallback — both halves of it were the same missing binary.
RUN curl -fsSLo /usr/local/bin/kubectl https://dl.k8s.io/release/v1.31.0/bin/linux/amd64/kubectl \
    && chmod +x /usr/local/bin/kubectl \
    && apt-get update \
    && apt-get install -y --no-install-recommends python3-yaml \
    && rm -rf /var/lib/apt/lists/*

# Install the browser the INSTALLED package asks for, rather than trusting
# the base image to carry it.
#
# The base image ships browsers for its own version and nothing else, so a
# Renovate bump of @playwright/test on its own left the two out of step and
# every test died at launch with
#
#   browserType.launch: Executable doesn't exist at
#   /ms-playwright/chromium_headless_shell-<build>/chrome-headless-shell
#
# which reads as a broken environment rather than a version mismatch. That
# blocked every promotion three times running (1.60.0, 1.61.0, 1.61.1),
# because nothing links a Dockerfile FROM to a package.json dependency and
# Renovate cannot see across the two.
#
# Done at build time, not at run time, deliberately: this layer already
# reaches the network (kubectl above), whereas the e2e Job is on the
# promotion gate's critical path and currently needs no egress for browsers.
# Downloading per-run would trade a version mismatch for a CDN outage, and an
# ephemeral Job has nowhere to cache to without a shared volume.
#
# `npx playwright install` resolves the build from the version in
# node_modules, so the base image now only has to supply the OS libraries.
# Keep the FROM roughly current for those, but a drifted tag is no longer
# able to break the run.
RUN npx playwright install chromium

# Real Firefox and geckodriver, for tests/extensions.spec.js: the browser
# extension installed in the browser people use. Playwright's Firefox cannot
# install extensions. Pinned by version and hash, like anything else the gate
# depends on; bump all three together, the hash from Mozilla's
# releases/<version>/SHA256SUMS.
ARG FIREFOX_VERSION=159.0
ARG FIREFOX_SHA256=54536fcd120af484d4c56272a5a1cf4af57b9c713d1a3b1e775da192dd541fcd
ARG GECKODRIVER_VERSION=0.37.1
RUN apt-get update && apt-get install -y --no-install-recommends xz-utils && rm -rf /var/lib/apt/lists/* \
 && curl -fsSLo /tmp/firefox.tar.xz "https://ftp.mozilla.org/pub/firefox/releases/${FIREFOX_VERSION}/linux-x86_64/en-US/firefox-${FIREFOX_VERSION}.tar.xz" \
 && echo "${FIREFOX_SHA256}  /tmp/firefox.tar.xz" | sha256sum -c - \
 && tar -xJf /tmp/firefox.tar.xz -C /opt \
 && rm /tmp/firefox.tar.xz \
 && curl -fsSL "https://nexus.void42.internal/repository/github-releases/mozilla/geckodriver/releases/download/v${GECKODRIVER_VERSION}/geckodriver-v${GECKODRIVER_VERSION}-linux64.tar.gz" \
    | tar -xz -C /usr/local/bin geckodriver
ENV FIREFOX_BIN=/opt/firefox/firefox
ENV GECKODRIVER_BIN=/usr/local/bin/geckodriver

# The extension those tests install: fontem-browser-extension at the commit in
# extension.ref, which CI checks out next to this Dockerfile. Bumping that file
# is how a new extension release reaches the gate.
COPY extension/src extension/src
ENV EXTENSION_SRC=/app/extension/src

# The browsers and ffmpeg Playwright downloaded are in no package database:
# declare them for the image SBOM (docker-build-sign's coverage check).
COPY sbom-declare.py /tmp/sbom-declare.py
RUN mkdir -p /usr/share/void42/sbom \
 && python3 /tmp/sbom-declare.py > /usr/share/void42/sbom/declared.json \
 && rm /tmp/sbom-declare.py

# Default target: TESTING, never production. e2e is a promotion gate —
# it runs against testing before staging and against staging before
# prod, and is not pointed at the live site. The promote workflows set
# BASE_URL explicitly; this default only matters if someone runs the
# image by hand.
ENV BASE_URL=https://fontem.testing.void42.internal

CMD ["npx", "playwright", "test", "--project=chromium", "--project=extensions"]
