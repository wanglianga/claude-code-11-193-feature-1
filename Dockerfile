# 剧院座席核对与本地预留台 —— 多阶段构建（React + TS + Vite 静态产物）
FROM node:22-alpine AS build
WORKDIR /app

# 国内镜像源；Playwright 仅用于本地验收脚本，构建镜像不需要下载浏览器
ENV npm_config_registry=https://registry.npmmirror.com \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

COPY package.json package-lock.json* .npmrc ./
RUN if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi

COPY tsconfig.json vite.config.ts index.html ./
# public/ 含随附的 /inventory 另一售票端（sales.js + 演练页），Vite 会原样拷入 dist/inventory
COPY public ./public
COPY src ./src
RUN npm run build

FROM nginx:1.27-alpine AS serve
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 8765
HEALTHCHECK --interval=10s --timeout=3s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8765/ >/dev/null 2>&1 || exit 1
CMD ["nginx", "-g", "daemon off;"]
