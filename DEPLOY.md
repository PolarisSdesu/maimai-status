# 部署指南 (Rocky Linux / Node.js + PM2)

本项目采用 **SvelteKit (`@sveltejs/adapter-node`) + SQLite (`better-sqlite3`)**，部署方式采用基于版本的原子发布（Release-based Atomic Deploy），与 `blog` 项目保持一致。

## 1. 服务器前置条件

- Node.js 20+、`npm`、`PM2`（`npm i -g pm2`）
- 编译工具链：`gcc-c++` / `build-essential`、`python3`（供 `better-sqlite3` 在 Linux 上编译原生模块）

## 2. 一键部署与回滚

```bash
# 本地执行（Mac）：构建 → rsync 到新版本目录 → 复用/安装依赖 → 原子切换 current → 重载 PM2 → 健康检查
./deploy.sh

# 如需强制工作区干净后再发布：
REQUIRE_CLEAN=1 ./deploy.sh

# 回滚到上一个健康版本（或指定版本号前缀）：
./scripts/rollback.sh
./scripts/rollback.sh 20261202120000

# 手动验证线上接口与缓存头：
./scripts/check-deploy.sh
```

> 当 `package.json` 未变化时，`deploy.sh` 会自动硬链接上一版本的 `node_modules`，跳过 `better-sqlite3` 的重复编译；若健康检查或验证失败，脚本会自动回滚到上一版本。

## 3. 服务器目录结构

```
/home/polariss/maimai-update/
├── current -> releases/<RELEASE_ID>   # 原子软链，PM2 始终从此处运行
├── data/                              # SQLite 数据库与备份（跨版本持久化，软链到每个 release）
│   └── maimai.db
├── logs/                              # PM2 日志
│   ├── error.log
│   └── out.log
├── releases/                          # 历史发布目录（默认保留最近 5 个）
│   └── 20261202120000-<sha>/
└── ecosystem.config.cjs               # PM2 配置
```

## 4. Nginx / OpenResty 反向代理

```nginx
server {
    listen 80;
    server_name maidata.polarissdesu.cn;

    # 动态页面与 JSON 接口务必开启 gzip
    gzip on;
    gzip_comp_level 5;
    gzip_min_length 1024;
    gzip_proxied any;
    gzip_vary on;
    gzip_types text/plain text/css application/json application/javascript text/javascript image/svg+xml;

    location / {
        proxy_pass http://127.0.0.1:3001;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

## 5. 数据库维护（SQLite）

首次清理大表或需要回收磁盘空闲页时（需先停 PM2 避免锁冲突，脚本会自动备份至 `data/backups/`）：

```bash
cd /home/polariss/maimai-update/current
pm2 stop maimai-update
npm run db:optimize
pm2 start maimai-update
```

## 6. 可选环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | `3001` | 服务监听端口 |
| `DB_PATH` | `data/maimai.db` | SQLite 数据库路径（PM2 中已指向共享的 `data/maimai.db`） |
| `TRIGGER_POLL_SECRET` | 空 | 若设置，`POST /api/trigger-poll` 需携带 `Authorization: Bearer <secret>` |
