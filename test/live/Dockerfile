FROM debian:12-slim
ARG APT_MIRROR=http://deb.debian.org
RUN sed -i "s|http://deb.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
    && apt-get update && apt-get install -y --no-install-recommends \
    xvfb x11-utils x11-xserver-utils xdotool xauth xfonts-base procps \
    libxtst6 libxfixes3 libxrandr2 libxkbfile1 dbus lsof ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY desktop.sh /desktop.sh
ENV DISPLAY=:0
WORKDIR /work
ENTRYPOINT ["sh", "/desktop.sh"]
