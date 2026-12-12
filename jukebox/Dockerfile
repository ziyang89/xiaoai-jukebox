# 小爱点歌台 · 镜像定义
# 零 npm 依赖，直接跑 Node 内置模块
FROM node:22-alpine

LABEL org.opencontainers.image.title="xiaoai-jukebox"
LABEL org.opencontainers.image.version="2.3.11"
LABEL org.opencontainers.image.description="局域网小爱音箱点歌台：搜索 / 队列 / 自动续播 / 无损直通与自动转码"

# tzdata 让日志时间正确；ffmpeg 用于把音箱放不了的格式转成能放的
# （flac/mp3 直通不转码，只有 m4a-ALAC / wav / ape 这类才需要；没有 ffmpeg 会退化为直接推流、可能无声）
RUN apk add --no-cache tzdata curl ffmpeg && \
    cp /usr/share/zoneinfo/Asia/Shanghai /etc/localtime && \
    echo "Asia/Shanghai" > /etc/timezone

WORKDIR /app
COPY server.js ./
COPY lib/ ./lib/
COPY public/ ./public/

# 默认配置（可被挂载的 /data/config.json 覆盖，或被 JB_* 环境变量覆盖）
# 允许原样直通给音箱的格式（其余格式先用 ffmpeg 转码）。按你的音箱型号调整：
# 老款（L05B/L05C/LX06 等）不支持 FLAC，就改成 mp3
ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    JB_PORT=58092 \
    JB_MUSIC_DIR=/music \
    JB_DATA_DIR=/data \
    JB_DIRECT_FORMATS=mp3,flac \
    JB_TRANSCODE_CACHE_MB=4096

RUN mkdir -p /music /data

EXPOSE 58092

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -fsS http://127.0.0.1:58092/api/health || exit 1

CMD ["node", "server.js"]
