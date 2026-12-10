"""Render ELY-only TLS passthrough routes; this script does not install or start a gateway."""
import json
import sys


def render(config):
    if config.get("chainId") != 99901:
        raise ValueError("Wrong gateway chain")
    rows = list(config.get("markets", {}).values())
    if not rows:
        raise ValueError("No Elysium routes")
    public = [r["bindPort"] for r in rows]
    private = [r["upstreamPort"] for r in rows]
    if len(set(public + private)) != 2 * len(rows) or not all(
        isinstance(p, int) and 1024 < p < 65536 for p in public + private
    ):
        raise ValueError("Route ports must be distinct unprivileged ports")
    if any(18443 <= p <= 18480 or p in {48273, 48274, 18545} for p in public + private):
        raise ValueError("Protected existing-service ports cannot be reused")
    result = """global
    maxconn 200
    nbthread 1
defaults
    mode tcp
    retries 0
    timeout connect 3s
    timeout queue 2s
    timeout client 20s
    timeout server 20s
"""
    for symbol, row in config["markets"].items():
        if not symbol.isascii() or not symbol.isalnum():
            raise ValueError("Invalid stock route")
        result += f"""
listen ely_{symbol}
    bind 0.0.0.0:{row['bindPort']}
    stick-table type ipv6 size 16k expire 1m store conn_cur,conn_rate(10s)
    tcp-request connection track-sc0 src
    tcp-request connection reject if {{ sc0_conn_cur gt 20 }} or {{ sc0_conn_rate gt 120 }}
    server operator 127.0.0.1:{row['upstreamPort']} maxconn 32
"""
    return result


if __name__ == "__main__":
    print(render(json.load(open(sys.argv[1]))))
