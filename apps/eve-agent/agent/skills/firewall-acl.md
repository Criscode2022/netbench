# Firewall / ACL

NetBench firewalls use a Linux-like CLI (no `enable`, `conf t`, or `end`) with stateful nftables-lite, zones `lan`/`wan`/`wifi`, allow/deny v4+v6, and `masquerade wan`.

## Reading current rules
- Check **both** `startupConfig` and `runningConfig` from `get_device`: `runningConfig` summarizes rules as `policy ...` without source CIDRs, while `startupConfig` shows the exact `nft` rules and source prefixes.

## Rule order and exact CLI (critical)
- **`nft add rule inet filter forward ...` PREPENDS to the top** of the rule list (newest `nft` rule is evaluated **first**, before any existing `drop`/`deny` rule).
  - Allow one source subnet to a TCP port while keeping other subnets blocked:
    `nft add rule inet filter forward ip saddr 10.0.10.0/24 tcp dport 22 accept`
  - Drop one source subnet to a TCP port:
    `nft add rule inet filter forward ip saddr 10.0.20.0/24 tcp dport 22 drop`
  - **Always specify `ip saddr <CIDR>`** when allowing a specific host or subnet — never add a blanket `tcp dport 22 accept` without `ip saddr`, or other subnets (like Wi-Fi) will also be allowed.
- **`policy <srcZone> <dstZone> allow|deny [tcp|udp|icmp [PORT]]` APPENDS to the bottom** of the rule list and takes zone names (`lan`, `wan`, `wifi`, `any`), **not** IP addresses. There is no `no policy` command.
- Established return traffic is allowed automatically after the first pass.
- IPv4 SNAT LAN → Internet uses `ip nat inside` / `ip nat outside` + overload on a router, or `masquerade wan` on a firewall.
- After editing firewall rules, call `run_check` to verify both allowed and denied traffic.
