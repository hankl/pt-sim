#!/usr/bin/env bash
# 一键重启 pt-sim API（默认 http://127.0.0.1:5178/ptsim）
#
#   bash scripts/restart.sh              # 或 pnpm restart（默认监听 0.0.0.0，可被反代/局域网访问）
#   PORT=8080 HOST=127.0.0.1 bash scripts/restart.sh   # 只允许本机访问
#
# 做的事：结束本项目占用该端口的旧进程 → 后台 nohup 启动 → 轮询健康检查 → 打印结果。
# 日志固定写到 services/api/api.log（已 gitignore）。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
API_DIR="$ROOT/services/api"
LOG="$API_DIR/api.log"
PORT="${PORT:-5178}"
# 默认绑 0.0.0.0：部署时由 nginx 反代或直接用 IP 访问；本机调试可显式传 HOST=127.0.0.1
HOST="${HOST:-0.0.0.0}"
URL="http://127.0.0.1:$PORT/ptsim"

# 对外访问提示：绑 0.0.0.0 时给出本机 IP，避免误判成 localhost 打不开
lan_ip() {
  hostname -I 2>/dev/null | awk '{print $1}'
}
STOP_TIMEOUT=8
START_TIMEOUT=40

say() { printf '%s\n' "$*"; }
die() { printf '✗ %s\n' "$*" >&2; exit 1; }

# 判断某个 pid 是否属于本项目（cwd 或命令行里含仓库路径），避免误杀别的程序
is_ours() {
  local pid="$1" cwd cmd
  cwd="$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')"
  cmd="$(ps -p "$pid" -o command= 2>/dev/null)"
  case "${cwd}|${cmd}" in
    *"${API_DIR}"* | *"${ROOT}"*) return 0 ;;
  esac
  return 1
}

# ── 1. 找出属于本项目的旧进程：占端口的 + cwd 在本服务目录下的 tsx/pnpm 包装进程 ──
pids_of_service() {
  {
    lsof -ti "tcp:${PORT}" -sTCP:LISTEN 2>/dev/null
    pgrep -f "src/server\.ts" 2>/dev/null | while read -r pid; do
      cwd="$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')"
      [ "$cwd" = "$API_DIR" ] && printf '%s\n' "$pid"
    done
    pgrep -f "pnpm start" 2>/dev/null | while read -r pid; do
      cwd="$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')"
      [ "$cwd" = "$API_DIR" ] && printf '%s\n' "$pid"
    done
  } | sort -u | tr '\n' ' '
}

# ── 2. 停止（先确认端口没有被别的程序占用）──
for pid in $(lsof -ti "tcp:${PORT}" -sTCP:LISTEN 2>/dev/null); do
  is_ours "$pid" || die "端口 ${PORT} 被其他程序占用（PID ${pid}），不敢乱杀；请换端口或手动处理"
done

old="$(pids_of_service)"
if [ -n "${old// /}" ]; then
  say "→ 停止旧进程：${old}"
  # shellcheck disable=SC2086
  kill ${old} 2>/dev/null
  for _ in $(seq "${STOP_TIMEOUT}"); do
    sleep 1
    [ -z "$(pids_of_service | tr -d ' ')" ] && break
  done
  if [ -n "$(pids_of_service | tr -d ' ')" ]; then
    # shellcheck disable=SC2046
    kill -9 $(pids_of_service) 2>/dev/null
    sleep 1
  fi
  if lsof -ti "tcp:${PORT}" -sTCP:LISTEN >/dev/null 2>&1; then
    die "端口 ${PORT} 仍被占用，请手动检查：lsof -iTCP:${PORT}"
  fi
  say "  已停止"
else
  say "→ 没有正在运行的实例"
fi

# ── 3. 启动 ──
command -v pnpm >/dev/null || die "找不到 pnpm"
say "→ 启动：PORT=${PORT} HOST=${HOST}（日志 ${LOG}）"
cd "$API_DIR" || die "进不去 $API_DIR"
PORT="${PORT}" HOST="${HOST}" nohup pnpm start >"${LOG}" 2>&1 &
newpid=$!
say "  PID ${newpid}"

# ── 4. 健康检查 ──
ok=0
for _ in $(seq "$START_TIMEOUT"); do
  sleep 1
  if ! kill -0 "$newpid" 2>/dev/null; then
    say "✗ 进程已退出，最近的日志："
    tail -n 20 "${LOG}"
    exit 1
  fi
  code="$(curl -fsS -o /dev/null -m 2 -w '%{http_code}' "${URL}" 2>/dev/null)"
  if [ "$code" = "200" ]; then ok=1; break; fi
done

if [ "$ok" = "1" ]; then
  say "✓ 已启动：${URL}（HTTP 200，PID ${newpid}）"
  if [ "$HOST" = "0.0.0.0" ]; then
    ip="$(lan_ip)"
    [ -n "$ip" ] && say "  局域网/反代入口：http://${ip}:${PORT}/ptsim"
  fi
  # 打印启动日志里有用的一行（场次/账号/恢复信息）
  grep -E "人类账号|已恢复|重开一场|已启动" "${LOG}" | tail -n 3
else
  say "✗ 健康检查超时（${START_TIMEOUT}s 内未返回 200），最近的日志："
  tail -n 20 "${LOG}"
  exit 1
fi
