#!/usr/bin/env bash
# HTTPS in front of both sites (start.sh https): Caddy terminates TLS with automatic Let's Encrypt certificates and
# passes each domain to its site on this machine. Sourced by start.sh after deploy-common.sh.
#   sudo ./start.sh https <Newsroom 域名> <AlphaScope 域名>   安装 Caddy、写配置、申请证书（旧的 IP:端口 照常能用）
#   sudo ./start.sh https close-ip                             两个网站只监听本机，只能从 HTTPS 域名访问
#   sudo ./start.sh https status                               域名、证书、各网站监听情况

CADDYFILE=/etc/caddy/Caddyfile
NR_ENV="$PROJECT_DIR/newsroom/data/newsroom.env"

nr_env_get() { grep -E "^$1=" "$NR_ENV" 2>/dev/null | tail -1 | cut -d= -f2- || true; }
nr_env_set() {
    [[ -f "$NR_ENV" ]] || fail "找不到 $NR_ENV（Newsroom 还没安装？）"
    if grep -qE "^$1=" "$NR_ENV"; then sed -i "s#^$1=.*#$1=$2#" "$NR_ENV"; else printf '%s=%s\n' "$1" "$2" >> "$NR_ENV"; fi
}

valid_domain() { [[ "$1" =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$ ]]; }

public_ip() { curl -fsS --max-time 5 https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}'; }

# the domain has to point here before Let's Encrypt can check it
check_dns() {
    local domain=$1 ip resolved
    ip=$(public_ip)
    resolved=$(getent ahostsv4 "$domain" | awk '{print $1; exit}')
    [[ -n "$resolved" ]] || fail "$domain 还没有解析记录：请在域名后台加一条 A 记录指向 $ip"
    [[ "$resolved" == "$ip" ]] || fail "$domain 解析到 $resolved，不是本机 $ip：请把 A 记录改成 $ip（改完可能要等几分钟生效）"
}

ensure_caddy() {
    command -v caddy >/dev/null && return 0
    say '安装 Caddy'
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq caddy >/dev/null
}

write_caddyfile() {
    local newsroom=$1 alphascope=$2 nr_port as_port
    nr_port=$(nr_env_get NEWSROOM_WEB_PORT); nr_port=${nr_port:-3300}
    as_port=$(web_port)
    if [[ -f "$CADDYFILE" ]] && ! grep -q '由 ./start.sh https 生成' "$CADDYFILE"; then
        cp "$CADDYFILE" "$CADDYFILE.bak.$(date +%s)"
        warn "原来的 $CADDYFILE 已备份"
    fi
    cat > "$CADDYFILE" <<EOF
# 由 ./start.sh https 生成，不要手改：改域名请重新运行  sudo ./start.sh https <Newsroom 域名> <AlphaScope 域名>
# 证书由 Caddy 自动申请和续期（Let's Encrypt），http 自动跳转到 https。

# Newsroom（编辑部后台、发布插件的接口 /api/feed/*）
$newsroom {
    encode gzip
    reverse_proxy localhost:$nr_port
}

# AlphaScope（数据看板，网页自带账号密码）
$alphascope {
    encode gzip
    reverse_proxy localhost:$as_port
}
EOF
    caddy validate --config "$CADDYFILE" --adapter caddyfile >/dev/null 2>&1 || fail "Caddy 配置检查没通过：caddy validate --config $CADDYFILE"
}

wait_https() {
    local url=$1
    for _ in $(seq 1 60); do
        curl -fsS -o /dev/null --max-time 10 "$url" 2>/dev/null && return 0
        sleep 2
    done
    return 1
}

setup_https() {
    local newsroom=${1:-} alphascope=${2:-}
    [[ -n "$newsroom" && -n "$alphascope" ]] || fail '用法：sudo ./start.sh https <Newsroom 域名> <AlphaScope 域名>'
    valid_domain "$newsroom" || fail "域名格式不对：$newsroom"
    valid_domain "$alphascope" || fail "域名格式不对：$alphascope"
    [[ "$newsroom" != "$alphascope" ]] || fail '两个网站要用两个不同的域名'
    check_dns "$newsroom"
    check_dns "$alphascope"
    if command -v ufw >/dev/null && ufw status | grep -q 'Status: active'; then
        ufw allow 80/tcp >/dev/null && ufw allow 443/tcp >/dev/null && say '防火墙已放行 80 / 443'
    fi
    ensure_caddy
    write_caddyfile "$newsroom" "$alphascope"
    env_set ALPHASCOPE_DOMAIN "$alphascope"
    env_set NEWSROOM_DOMAIN "$newsroom"
    # the login cookie is sent over HTTPS only from now on; the old http://IP:port page can no longer keep a login
    nr_env_set NEWSROOM_COOKIE_SECURE true
    nr_env_set NEWSROOM_PUBLIC_URL "https://$newsroom"
    systemctl enable -q caddy
    systemctl reload caddy 2>/dev/null || systemctl restart caddy
    systemctl restart newsroom-web.service
    say '等待证书签发并检查 https 访问（最多 2 分钟）'
    wait_https "https://$newsroom/zh/login" || fail "https://$newsroom 还打不开：查看  journalctl -u caddy -n 50"
    curl -fsS -o /dev/null --max-time 10 "https://$alphascope/zh" 2>/dev/null \
        || curl -sS -o /dev/null -w '%{http_code}' --max-time 10 "https://$alphascope/zh" | grep -q 401 \
        || fail "https://$alphascope 还打不开：查看  journalctl -u caddy -n 50"
    say "HTTPS 已启用：Newsroom  https://$newsroom    AlphaScope  https://$alphascope"
    warn 'Newsroom 网页登录现在只在 https 下有效；旧的 http://IP:端口 暂时还能打开，发布插件也还能用旧地址'
    say '浏览器插件更新到 0.3.0 后会自动改用新地址；都切换好后运行  sudo ./start.sh https close-ip  关掉明文访问'
}

close_ip() {
    [[ -n "$(env_get NEWSROOM_DOMAIN)" ]] || fail '还没启用 HTTPS：先运行  sudo ./start.sh https <Newsroom 域名> <AlphaScope 域名>'
    # extensions still on an old version would lose the server: say which, and let a person decide
    local old
    old=$(cd /tmp && runuser -u postgres -- psql -d newsroom -XAtq -c "SELECT name || ' ' || coalesce(client_state->>'version', '?')
            FROM api_token WHERE active AND heartbeat_at > now() - interval '30 minutes'
              AND coalesce(client_state->>'version', '0') < '0.3.0'" 2>/dev/null || true)
    if [[ -n "$old" ]]; then
        warn "这些插件最近半小时还在用旧版本（关掉后会连不上，需要更新到 0.3.0）："
        printf '%s\n' "$old" | sed 's/^/    /'
        read -r -p '仍然关掉明文访问？[y/N] ' yes
        [[ "$yes" == [yY] ]] || fail '已取消'
    fi
    env_set ALPHASCOPE_WEB_HOST localhost
    nr_env_set NEWSROOM_WEB_HOST localhost
    install_units  # the web unit reads ALPHASCOPE_WEB_HOST
    systemctl restart alphascope-web.service newsroom-web.service
    verify_services
    wait_https "https://$(env_get NEWSROOM_DOMAIN)/zh/login" || fail 'Newsroom 的 https 访问异常：查看  journalctl -u caddy -n 50'
    say "明文访问已关闭：$(web_port) 和 $(nr_env_get NEWSROOM_WEB_PORT) 端口只监听本机，只能从 https 域名访问"
}

https_status() {
    local nr as
    nr=$(env_get NEWSROOM_DOMAIN); as=$(env_get ALPHASCOPE_DOMAIN)
    [[ -n "$nr" ]] || { say '还没启用 HTTPS'; return 0; }
    say "Newsroom   https://$nr    AlphaScope  https://$as"
    systemctl is-active -q caddy && say 'Caddy 运行中' || warn 'Caddy 没有运行'
    for d in "$nr" "$as"; do
        printf '  %s 证书到期：' "$d"
        echo | openssl s_client -servername "$d" -connect "$d:443" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null \
            | cut -d= -f2 || echo '读不到'
    done
    say "网页监听：AlphaScope $(env_get ALPHASCOPE_WEB_HOST 0.0.0.0):$(web_port)    Newsroom $(nr_env_get NEWSROOM_WEB_HOST):$(nr_env_get NEWSROOM_WEB_PORT)"
}
