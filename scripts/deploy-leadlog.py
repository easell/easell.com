#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
询盘台账上线脚本（2026-11-29）
────────────────────────────────────────
用途：把 contact-server.cjs v2（含 /api/lead-log /api/lead-ding）部署到阿里云 ECS，
      写入 LEAD_LOG_TOKEN / LEAD_LOG_DIR 环境变量，nginx 加两条路由，重启并验证。

用法（在 easell 项目根执行）：
    SRV_PWD='root密码' LEAD_LOG_TOKEN='台账令牌' python scripts/deploy-leadlog.py

步骤：
    1. node --check 校验后原子替换 /opt/easell/contact-server.cjs（原文件留 .bak）
    2. 用仓库 service 模板（令牌替换占位符）整文件写 /etc/systemd/system/easell-contact.service
    3. 在 nginx 站点配置的 /api/contact 块后插入 /api/lead-log /api/lead-ding 两个 location
    4. daemon-reload + 重启服务 + nginx -t + reload
    5. 服务器本地与公网双向验证；测试记录落库后即删（site=DEPLOY-TEST）
"""
import os
import sys

import paramiko

HOST = "47.104.165.13"
USER = "root"
HERE = os.path.dirname(os.path.abspath(__file__))
DEPLOY = os.path.join(os.path.dirname(HERE), "deploy-aliyun")

sys.stdout.reconfigure(encoding="utf-8")


def main():
    pwd = os.environ.get("SRV_PWD", "")
    token = os.environ.get("LEAD_LOG_TOKEN", "")
    if not pwd or not token:
        sys.exit("✗ 需要 SRV_PWD 与 LEAD_LOG_TOKEN 两个环境变量")

    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect(HOST, 22, USER, pwd, timeout=20, banner_timeout=30)

    def sh(cmd, t=120):
        si, so, se = c.exec_command(cmd, timeout=t)
        out = so.read().decode("utf-8", "replace").strip()
        err = se.read().decode("utf-8", "replace").strip()
        code = so.channel.recv_exit_status()
        return code, out, err

    sftp = c.open_sftp()

    # 1. 上传并原子替换服务端脚本
    sftp.put(os.path.join(DEPLOY, "contact-server.cjs"), "/tmp/contact-server.cjs.new")
    code, out, err = sh(
        "cp /tmp/contact-server.cjs.new /tmp/contact-server.check.cjs && "
        "node --check /tmp/contact-server.check.cjs && rm -f /tmp/contact-server.check.cjs && "
        "cp /opt/easell/contact-server.cjs /opt/easell/contact-server.cjs.bak && "
        "mv /tmp/contact-server.cjs.new /opt/easell/contact-server.cjs && echo OK"
    )
    print(f"① 服务端脚本：code={code} {out} {err}")
    if code != 0:
        sys.exit("✗ 脚本校验/替换失败，已中止")

    # 2. systemd 服务文件（整文件写入，令牌只落服务器）
    svc = open(os.path.join(DEPLOY, "easell-contact.service"), encoding="utf-8").read()
    svc = svc.replace("填台账令牌", token)
    with sftp.open("/etc/systemd/system/easell-contact.service", "w") as f:
        f.write(svc)
    code, out, err = sh(
        "systemctl daemon-reload && systemctl restart easell-contact && sleep 1 && systemctl is-active easell-contact"
    )
    print(f"② systemd 重启：code={code} {out} {err}")

    # 3. nginx 插入两条路由（在 /api/contact 块结束后插入）
    code, conf, err = sh("grep -rl 'api/contact' /etc/nginx/sites-enabled/ | head -1")
    if code != 0 or not conf:
        sys.exit(f"✗ 找不到 nginx 站点配置：{err}")
    conf_path = conf.splitlines()[0]
    _, cur, _ = sh(f"cat {conf_path}")
    if "/api/lead-log" in cur:
        print("③ nginx：路由已存在，跳过")
    else:
        anchor = "location = /api/contact {"
        i = cur.find(anchor)
        if i == -1:
            sys.exit("✗ nginx 配置里找不到 /api/contact 块，请人工检查")
        j = cur.find("\n    }", i)
        if j == -1:
            sys.exit("✗ nginx /api/contact 块边界异常，请人工检查")
        insert_at = j + len("\n    }")
        block = (
            "\n\n    # 询盘台账（2026-11-29 新增，token 鉴权，五站上报 + 周报自动化取数/回发）\n"
            "    location = /api/lead-log {\n"
            "        proxy_pass http://127.0.0.1:8787;\n"
            "        proxy_http_version 1.1;\n"
            "        proxy_set_header Host $host;\n"
            "        proxy_set_header X-Real-IP $remote_addr;\n"
            "        proxy_set_header X-Forwarded-Proto https;\n"
            "        client_max_body_size 1m;\n"
            "    }\n"
            "    location = /api/lead-ding {\n"
            "        proxy_pass http://127.0.0.1:8787;\n"
            "        proxy_http_version 1.1;\n"
            "        proxy_set_header Host $host;\n"
            "        proxy_set_header X-Real-IP $remote_addr;\n"
            "        proxy_set_header X-Forwarded-Proto https;\n"
            "        client_max_body_size 1m;\n"
            "    }"
        )
        new_conf = cur[:insert_at] + block + cur[insert_at:]
        tmp_local = os.path.join(os.environ.get("TEMP", "/tmp"), "easell-nginx-new.conf")
        open(tmp_local, "w", encoding="utf-8").write(new_conf)
        sftp.put(tmp_local, "/tmp/easell-nginx-new.conf")
        code, out, err = sh(f"cp {conf_path} {conf_path}.bak && cp /tmp/easell-nginx-new.conf {conf_path} && nginx -t && nginx -s reload && echo OK")
        print(f"③ nginx 路由：code={code} {out} {err}")
        if code != 0:
            sh(f"cp {conf_path}.bak {conf_path} && nginx -s reload")
            sys.exit("✗ nginx 校验失败，已回滚")

    # 4. 双向验证
    code, out, err = sh(
        "sleep 1 && "
        "curl -s -o /dev/null -w '%{http_code}' -X POST https://www.easell.com/api/lead-log "
        f"-H 'x-lead-token: {token}' -H 'content-type: application/json' "
        "-d '{\"site\":\"DEPLOY-TEST\",\"name\":\"部署验证\",\"ts\":\"2026-11-29T00:00:00.000Z\"}' && echo && "
        "curl -s -o /dev/null -w '%{http_code}' -X POST https://www.easell.com/api/lead-log "
        "-H 'content-type: application/json' -d '{\"site\":\"X\"}' && echo && "
        "curl -s -o /dev/null -w '%{http_code}' https://www.easell.com/api/contact && echo && "
        "sed -i '/DEPLOY-TEST/d' /opt/easell/leadlog/leads-*.jsonl && echo cleaned"
    )
    print(f"④ 验证（POST合法/无token/GET contact/清理测试行）：{out} {err}")
    c.close()
    print("\n✓ 询盘台账部署完成")


if __name__ == "__main__":
    main()
