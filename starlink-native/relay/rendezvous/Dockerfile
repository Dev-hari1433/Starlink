# Build from the workspace root: docker build -f relay/rendezvous/Dockerfile .
FROM rust:1-alpine AS build
RUN apk add --no-cache musl-dev
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates crates
COPY relay relay
RUN cargo build --release --locked -p starlink-rendezvous \
    && cp "$(find target/release -maxdepth 1 -name starlink-rendezvous -type f)" /starlink-rendezvous

# Nothing but the program: no shell, nowhere to write.
FROM scratch
COPY --from=build /starlink-rendezvous /starlink-rendezvous
USER 65534:65534
ENTRYPOINT ["/starlink-rendezvous"]
