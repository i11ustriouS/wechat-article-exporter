# 公众号图文导出工具
FROM node:22-alpine

WORKDIR /app

# 零依赖，只需要拷源码，不需要 npm install
COPY package.json ./
COPY server.mjs store.mjs wechat.mjs export.mjs zip.mjs ./
COPY web ./web

# 数据目录放到可挂载的路径，避免重新部署丢密码和记录
ENV DATA_DIR=/data
RUN mkdir -p /data && chown -R node:node /data /app

USER node

# 云平台通过 PORT 注入端口，默认 8787
ENV PORT=8787
EXPOSE 8787

CMD ["node", "server.mjs"]
