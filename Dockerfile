# The build runs on the builder's own processor and cross-compiles, as
# emulating a 32-bit Pi would be very slow.
FROM --platform=$BUILDPLATFORM golang:1.27.5-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
COPY web ./web
ARG TARGETOS TARGETARCH TARGETVARIANT
# TARGETVARIANT is v7 for a Pi and empty for amd64, where GOARM means nothing.
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH GOARM=${TARGETVARIANT#v} \
    go build -trimpath -ldflags="-s -w" -o /homelab-map .

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /homelab-map /homelab-map
EXPOSE 3002
HEALTHCHECK --interval=60s --timeout=10s --start-period=10s CMD ["/homelab-map", "-healthcheck"]
ENTRYPOINT ["/homelab-map"]
