---
title: 一把 Yubikey 实现的 dotfiles 跨机无缝迁移初体验
published: 2026-12-07
pinned: false
description: "从原地 git 管理的 ~/.config 迁到 chezmoi，顺便把 GPG 加密子钥写进 YubiKey，打通本地解密、SSH 转发远程解密与离线恢复。"
tags: ["Linux", "chezmoi", "YubiKey", "GPG", "dotfiles"]
image: ./136551559_p0.png
category: Linux
---

之前管理配置一直是在 `~/.config` 里直接 `git init`，配一个全忽略再加 `!dir/` 白名单的 `.gitignore`。起初够轻便，久了问题也就出来了：家目录里的 `.zshrc`、`.gitconfig`、`.ssh/config` 管不到，子模块和缓存文件动不动把 `git status` 弄脏，带 token 或密码的配置更是不敢往里塞。

最近装了 `chezmoi`（`v2.74.1`），干脆把整套配置从原地 git 迁出来，再把手头的 YubiKey 5（OpenPGP v3.4）接进去：常规 dotfiles 和 `~/.config` 交给 chezmoi，敏感配置密文进库、本地插卡解密；连无头服务器时走 SSH 转发把卡的能力借过去；再另备一把离线恢复钥防丢卡。

## 从 `~/.config/.git` 迁到 `chezmoi`

旧的 `~/.config` 仓库里有 313 个受控文件，外加 6 个本地未 push 的 commit、12 处未提交修改，以及两个子模块——一个指向自身是个空壳，另一个 `quickshell/caelestia` 底下躺着 4.9 GB 的构建产物。把 `.git` 放在配置目录原地，跑起来的工具缓存很容易和版本库搅在一起。

动手前先打 bundle 备份历史并补推提交：

```bash
git -C "$HOME/.config" bundle create "$HOME/backups/dotconfig-repo-2026-12-07.bundle" --all
git -C "$HOME/.config" push

chezmoi init
chezmoi add "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.zshrc" "$HOME/.gitconfig" "$HOME/.ssh/config"
# 再用 git ls-files 列出旧仓库的 309 个文件批量 add（跳过 .gitignore/.gitmodules 与子模块），并补上之前漏掉的 hypr/lua/*.lua
```

导入后拿 `chezmoi --destination /tmp/v apply` 渲染到空目录，与原文件逐字节比对（含 `755` 权限和软链接），确认无误后再删掉 `~/.config/.git` 和白名单 `.gitignore`，将旧库归档只读。

迁移中有两处需要单独处理：

第一是 **`chezmoi` 不托管自身配置**。直接 `chezmoi add ~/.config/chezmoi/chezmoi.toml` 会报错，得在源目录改写 `.chezmoi.toml.tmpl`，由新机 `chezmoi init` 时生成。需要注意 `.chezmoi.toml.tmpl` 里不能引用它自己 `[data]` 节定义的变量，否则首次渲染会报 `map has no entry`。

第二是 **`quickshell/caelestia` 剥离成 external**。为保住 `build/` 和 `package/src/` 里的构建缓存，先把 `~/.config/.git/modules/quickshell/caelestia` 拷成独立 `.git` 并清掉 `core.worktree`，再在 `.chezmoiexternal.toml` 里声明成 `git-repo`：

```toml
[".config/quickshell/caelestia"]
    type = "git-repo"
    url = "https://github.com/<user>/caelestia-shell.git"
    refreshPeriod = 0
    clone.args = ["--branch", "main"]
```

`refreshPeriod = 0` 下日常 `chezmoi apply` 约 80 ms，不会每次联网拉取；需要跟进上游时再传 `--refresh-externals=always`。

## 为什么不用 YubiKey 上的 `sk` 密钥

卡上原本已经有用于 SSH 登录的 `sk-ssh-ed25519@openssh.com`，一开始想直接拿来加密，核对后发现走不通：

- `id_ed25519_sk` 是 FIDO2 凭证，ssh-agent 只提供认证签名，没有通用非对称解密接口；`age` 虽然支持普通 `ssh-ed25519`，但不支持硬件 `sk` 密钥。
- `age-plugin-yubikey` 走 PIV 槽，依赖本地 PC/SC 硬件通信，无法通过 SSH 转发到无头服务器。

同一把卡上还有个独立的 OpenPGP 应用，`gpg --card-status` 显示三个槽位全空；本地 `~/.gnupg` 里也正好有平时签 git commit 的 `rsa4096` 密钥（主钥 `SCEAR` + 子钥 `SEA`）。最终方案定为 **OpenPGP 硬件卡 + `chezmoi` 多接收者**。

## 写卡时的两个问题：`pcscd` 冲突与 `Bad PIN`

用 `gpg --edit-key` 的 `keytocard` 把加密子钥写进槽 2 时，先后踩到两个问题。

### `No such device`：驱动抢占设备

执行写卡直接报错：

```text
gpg: selecting card failed: No such device
gpg: key operation not possible: No such device
```

查 `journalctl -u pcscd` 和 `lsusb`，原因是 `pcscd.socket` 按需拉起后，桌面上开着的 Yubico Authenticator（PC/SC 客户端）占住了接口：

```text
ccid_usb.c:681:OpenUSBByName() Can't claim interface 3/2: LIBUSB_ERROR_BUSY
winscard.c:281:SCardConnect() Error Reader Exclusive
```

`pcscd` 独占 USB CCID 接口时，GnuPG 内置 CCID 驱动进不去；反过来内置驱动占着，`pcscd` 也会报 `LIBUSB_ERROR_BUSY`。在 `~/.gnupg/scdaemon.conf` 加一行让 `scdaemon` 统一走 `pcscd` 即可：

```text
# ~/.gnupg/scdaemon.conf
disable-ccid
```

退出 Yubico Authenticator 后执行 `gpgconf --kill scdaemon`，读卡器恢复正常：

```text
Reader ...........: Yubico YubiKey OTP FIDO CCID 00 00
```

之后凡是做 GPG 写卡操作，提前关掉 Yubico Authenticator 就不会再撞 `Reader Exclusive`。

### `KEYTOCARD failed: Bad PIN`：重置 OpenPGP 应用

调试时 Admin PIN 重试次数掉到 `3 0 1`。在 Yubico Authenticator 的 OpenPGP 页面确认 Management key 和 PUK 仍处于 `Default used` 状态，且卡上还没有写入任何密钥，直接装 `yubikey-manager` 重置即可，没有数据损失：

```bash
sudo systemctl restart pcscd
sudo pacman -S --needed yubikey-manager
ykman openpgp reset
```

确认 `gpg --card-status` 重试计数回到 `3 0 3`，并在确认备份私钥可正常加解密与签名后，重新执行 `keytocard`。注意 `gpg --edit-key` 里**主钥没有编号，`key 1` 选中的是第一个子钥** `ssb*`，选中后选 `(2) Encryption key` 并 `save`：

```text
Reader ...........: Yubico YubiKey OTP FIDO CCID 00 00
Key attributes ...: rsa2048  rsa4096  rsa2048
PIN retry counter : 3 0 3
Signature key ....: [none]
Encryption key....: A42F E265 58C7 8F38 C1F4  3051 7F67 6441 3ADF 4DD6
```

之后 `gpg -K` 中子钥显示为 `ssb>`，表示私钥已经移出本机磁盘。

## 主钥留本地导致的 git 签名问题

为了避免每次 `git commit` 都要插卡输 PIN，这次没有把主钥放进签名槽，只把加密子钥上了卡。

写卡后测试提交立刻报错：

```text
gpg: signing failed: Invalid ID
```

原因是原本的子钥带 `[SEA]` 能力，GnuPG 默认优先拿子钥签名；移进加密槽后无法签名，但 GnuPG 仍会尝试找它。解决方式是在 `~/.gitconfig`（即 chezmoi 源里的 `dot_gitconfig`）的 `signingkey` 末尾加 `!`，强制使用主钥：

```ini
[user]
    signingkey = <PRIMARY_KEY_ID>!
```

改完重新提交，恢复 `Good signature`。

## 离线恢复钥与多接收者

只靠单张 YubiKey 风险太高，另外生成了一把 `rsa4096` 仅加密的恢复钥，导出私钥并在隔离 `GNUPGHOME` 验证可独立解密后，从本机钥匙环删掉恢复钥的私钥（本地仅保留公钥）。备份的私钥、主钥与吊销证书打包后用 `gpg --symmetric --cipher-algo AES256` 套一层口令存进 NAS，避免明文留在带快照的存储里。

`.chezmoi.toml.tmpl` 配置双接收者：

```toml
encryption = "gpg"

[gpg]
    recipients = [
        "<PRIMARY_FPR>",    # 主钥（实际加密到卡上的子钥）
        "<RECOVERY_FPR>",   # 离线恢复钥
    ]
```

用临时文件测试 `chezmoi add --encrypt`，`gpg --list-packets` 能看到密文头里同时有两个 `keyid`，本地插卡或隔离目录导入恢复钥都能解开。

## SSH 转发远程解密

连无头服务器时通过 `ssh -R` 转发本地的 `extra-socket` 即可，实测有两处和常见教程不大一样：

一是**远端不一定需要私钥存根**。仓库里放了两把公钥后，用 `socat` 模拟 `ssh -R` 把 `/run/user/1000/gnupg/S.gpg-agent.extra` 映射到临时 `GNUPGHOME` 测试解密，虽然会输出 `problem with fast path key listing: Forbidden - ignored`（extra socket 禁用了 `KEYINFO` 与私钥导出），但解密正常完成。

二是 **GnuPG 2.4.6+ 自定义 `GNUPGHOME` 的路径会变**。默认 `GNUPGHOME` 对应 `/run/user/<uid>/gnupg/S.gpg-agent`，自定义 homedir 则会变成 `/run/user/<uid>/gnupg/d.<hash>/S.gpg-agent`。由于不同机器远端 UID 也不同，写了个脚本 `~/.local/bin/gpg-ssh` 统一处理：

```sh
#!/bin/sh
set -eu
host=$1; shift
extra=$(gpgconf --list-dirs agent-extra-socket)
remote=$(ssh -o BatchMode=yes "$host" 'printf "/run/user/%s/gnupg/S.gpg-agent" "$(id -u)"')
ssh -o BatchMode=yes "$host" 'gpgconf --kill gpg-agent' >/dev/null 2>&1 || true
ssh -o BatchMode=yes "$host" "mkdir -p \"\$(dirname '$remote')\"" >/dev/null 2>&1 || true
exec ssh -o RemoteForward="$remote:$extra" "$host" "$@"
```

远端 `sshd_config` 需开启 `StreamLocalBindUnlink yes`，否则断线重连会因残留 socket 绑定失败。

## 常用的 chezmoi 命令

```bash
# 新增或更新受管文件
chezmoi add ~/.zshrc
chezmoi add --encrypt ~/.config/some-secret.conf

# 预览变更并应用到家目录
chezmoi diff
chezmoi apply

# 修改源目录文件或直接编辑密文（保存时自动重新加密）
chezmoi edit ~/.config/some-secret.conf

# 拉取远程更新并应用（含 external）
chezmoi update
chezmoi apply --refresh-externals=always

# 新机初始化并拉取仓库
chezmoi init --apply <your-github-username>
```

> 封面来自 [画师 Momon Taruto](https://www.pixiv.net/users/68935751) 的 [光樹の湖 ― The Lake of Radiant Roots](https://www.pixiv.net/artworks/136551559)。
>
> ![光樹の湖 ― The Lake of Radiant Roots](./136551559_p0.png)
