"""Create an allowlisted source export without changing the working site."""
import argparse
import hashlib
import json
import re
import shutil
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = ".remo-export-manifest.json"
DEFAULT_OUTPUT = ROOT.parent / "remo-open-source"

ROOT_FILES = "LICENSE SECURITY.md THIRD_PARTY_NOTICES.md CONTRIBUTING.md .gitignore index.html styles.css home.js"
DOCS = """
    architecture.md user-guide.md development.md contracts-and-markets.md
    token-utility.md security-model.md open-source-scope.md
    images/home.png images/workspace.png images/markets.png
"""
GITHUB = "workflows/ci.yml PULL_REQUEST_TEMPLATE.md ISSUE_TEMPLATE/bug_report.md"
APP_FILES = """
    agent-pairing.js app.css app.js automation.js chain-config.js detail-panel.js
    docs.js elysium-reference.js folio-picker.js holder-status.js holder-utility.js
    index.html legacy-history.js market-activity-core.js market-activity.js market.js
    network.js order-bridge.js order-desk.js order-receipt.js personal-history.js
    private-hub-scope.js private-market-config.js private-risk.js private.html private.js
    radar-benefits.js reference-ready.js settlement-reference.js spread-radar.js
    stock-directory.js stock-history.js stock-logos.js stock-metadata.js stock-picker.js
    strategies.js tradingview-symbols.js transaction-activity.js underlying-quotes.js
    usdc-conversion.js wallet-session.js workspace.js
"""
APP_DATA = """
    chain-config.json deployment.json holder-utility.json market-activity.json
    private-contracts.json private-hub-contracts.json private-markets.json
    private-stock-catalog.json underlying-quotes.json
    elysium-contracts.json elysium-market.json elysium-ant.json elysium-mu.json
    elysium-nvda.json elysium-qqq.json elysium-skhy.json elysium-spy.json
    elysium-eqaapl.json elysium-eqamzn.json elysium-eqant.json elysium-eqgoog.json
    elysium-eqmeta.json elysium-eqmsft.json elysium-eqmu.json elysium-eqnvda.json
    elysium-eqqqq.json elysium-eqspcx.json elysium-eqspy.json elysium-eqtsla.json
"""
TOOLS = """
    admission admission_fixture admission_limits admission_private agent_bridge
    agent_keeper daily_strategy elysium_constructor_check elysium_deployment_plan
    elysium_desk_fixture elysium_ingress elysium_launch_adapter elysium_operator_group
    elysium_preflight elysium_quote_snapshot elysium_reference_demand
    elysium_reference_keeper elysium_reference_preflight elysium_reference_service
    holder_launch_watch holder_radar holder_radar_data keeper_rpc local_market
    local_order market_activity personal_history_fixture private_agent private_sponsor
    radar_quotes reference_policy session_agent session_state
"""
TESTS = """
    admission admission_abuse admission_limits admission_private admission_retry agent_bridge
    agent_keeper daily_strategy elysium_deployment_plan elysium_desk_acceptance
    elysium_ingress elysium_operator_group elysium_port elysium_reference
    elysium_reference_demand elysium_reference_keeper elysium_reference_service
    elysium_workflow funding_reference holder-utility holder_launch_watch
    holder_radar holder_radar_data keeper_rpc market_activity order_receipt
    private_agent private_sponsor radar_quotes reference_policy reference_ready
    session_agent underlying_quotes
"""
ASSETS = """
    app-navigation.css app-theme.css clyve-brand.css clyve-light-flow.css
    clyve-light-flow.js desk-account.css desk-forms.css desk-heading.css
    detail-panel.css folio-interface.css folio-palette.css
    home-stock-logos.js layout.css radar-benefits.css scrollbars.css
    spread-radar.css stock-branding.js stock-directory.css stock-picker.css
    ticket-quote.css title-motion.css title-motion.js transaction-activity.css
    wallet-session.css dm-sans.woff2 geist.woff2 instrument-serif.woff2
    jakarta.woff2 jetbrains.woff2 dm-sans-license.txt geist-OFL.txt
    instrument-serif-license.txt jetbrainsmono-OFL.txt plusjakartasans-OFL.txt
    react-bits-LICENSE.txt
    folio.svg shield-check.svg wallet.svg workspace.svg
    remo-icon.png remo-mark.png
    brands/sources.json wallets/sources.txt wallets/LICENSE.txt
    icons/lucide-LICENSE.txt icons/navigation-sources.json
    vendor/lottie-light-5.13.0.min.js vendor/lottie-web-LICENSE.txt
    title-animations/Pexels-License.txt title-animations/sources.json
    title-animations/account.mp4 title-animations/market.mp4
    title-animations/markets.mp4 title-animations/overview.mp4
    title-animations/portfolio.mp4 title-animations/receipts.mp4
    title-animations/spread-radar.mp4 title-animations/strategies.mp4
    title-animations/trade.mp4 title-animations/transactions.mp4
"""
OPS = """
    gateway.py routes.example.json site.Caddyfile remo-Caddyfile
    remo-operators.service remo-reference.service newleaf-ely-activity.service
    newleaf-ely-activity.timer newleaf-ely-holder-watch.service
    newleaf-ely-keeper.service newleaf-ely-private-operator@.service
    newleaf-ely-quotes.service newleaf-ely-quotes.timer newleaf-ely-radar.service
    newleaf-ely-reference.service
"""
SECRET = re.compile(
    rb"-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----|"
    rb"(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]{25,}|"
    rb"(?:AKIA|ASIA)[A-Z0-9]{16}|"
    rb"""(?:private[_-]?key|mnemonic|api[_-]?key|secret[_-]?key|authorization)["']?\s*[:=]\s*["'](?:0x)?[a-fA-F0-9]{64}["']""",
    re.IGNORECASE,
)
SAFE_TEXT = {".css", ".html", ".js", ".mjs", ".json", ".md", ".py", ".service", ".sol", ".svg", ".timer", ".toml", ".txt"}
MARK = re.compile(r"(?:(?:\.\./)+|/)?assets/(?:brands|wallets)/[\w.-]+\.(?:png|svg|ico)(?:\?v=[\w-]+)?")
GSAP_SCRIPT = re.compile(r'<script\b[^>]*\bsrc="assets/(?:gsap|ScrollTrigger)\.min\.js(?:\?[^"]*)?"[^>]*></script>')
ORIGINAL_MARK_FILES = (
    "amd.svg aapl.svg googl.svg intc.svg meta.svg nflx.svg nvda.svg shop.svg tsla.svg uber.svg"
).split()


def scoped(directory, tokens):
    return [f"{directory}/{token}" for token in tokens.split()]


def members():
    paths = set(ROOT_FILES.split())
    paths.update(scoped("docs", DOCS))
    paths.update(scoped(".github", GITHUB))
    paths.update(scoped("app", APP_FILES))
    paths.update(scoped("app", APP_DATA))
    paths.update(scoped("assets", ASSETS))
    paths.update(scoped("ops/ely-dev", OPS))
    # The legacy interfaces are a compile-time dependency of the preserved tests.
    paths.update("protocol/src/" + p.name for p in (ROOT / "protocol/src").glob("*.sol"))
    paths.update("protocol/test/" + p.name for p in (ROOT / "protocol/test").glob("*.t.sol"))
    paths.update(f"tools/{name}.mjs" for name in TOOLS.split() if (ROOT / f"tools/{name}.mjs").is_file())
    paths.update(f"tools/{name}.test.mjs" for name in TESTS.split() if (ROOT / f"tools/{name}.test.mjs").is_file())
    paths.update("""
        tools/prepare_open_source.py tools/package_site.py
        tools/admission.md tools/private_agent.md tools/private_sponsor.md tools/session_agent.md
        tools/elysium_launch_adapter.md tools/elysium_reference_service.md
        app/vendor/ethers-6.17.0.js app/vendor/ethers-LICENSE.md
        protocol/.gitignore protocol/foundry.toml protocol/ELYSIUM.md protocol/risk-account.md
    """.split())
    return sorted(paths)


def safe_file(relative):
    path = ROOT / relative
    if not path.is_relative_to(ROOT) or path.resolve() != path or not path.is_file():
        raise ValueError(f"Unsafe or missing source member: {relative}")
    return path


def substitutions(name, data):
    if name == "app/chain-config.json":
        config = json.loads(data)
        config.get("deployment", {}).pop("serverIp", None)
        return (json.dumps(config, indent=2) + "\n").encode()
    if name == "ops/ely-dev/remo-Caddyfile":
        return data.replace(b"remodex.app", b"remo.example.com").replace(b"134.122.108.118", b"203.0.113.10")
    if name == "assets/stock-branding.js":
        return b"// The source export uses the workspace's ticker labels.\nexport const brandLogos = new Map()\n"
    if name == "app/wallet-session.js":
        return data.replace(b"'/assets/wallets/' + brand.id + '.svg'", b"''")
    if name in {"index.html", "app/index.html", "app/private.html", "styles.css"}:
        html = MARK.sub("/assets/shield-check.svg", data.decode())
        for image in ORIGINAL_MARK_FILES:
            html = re.sub(rf"assets/{re.escape(image)}(?:\?v=[\w-]+)?", "assets/shield-check.svg", html)
        if name == "index.html":
            html = GSAP_SCRIPT.sub("", html)
        return html.encode()
    return data


def scan(staging):
    inventory = {}
    for path in sorted(staging.rglob("*")):
        if path.is_symlink():
            raise ValueError(f"Symlink in staged export: {path.relative_to(staging)}")
        if not path.is_file() or path.name == MANIFEST:
            continue
        relative = path.relative_to(staging).as_posix()
        data = path.read_bytes()
        if path.suffix in SAFE_TEXT and path.name != "prepare_open_source.py" and SECRET.search(data):
            raise ValueError(f"Potential credential in staged export: {relative}")
        inventory[relative] = hashlib.sha256(data).hexdigest()
    return inventory


def export(output):
    output = output.absolute()
    if output.resolve() != output or not output.parent.is_dir():
        raise ValueError("Use a real destination path with an existing parent directory.")
    if output == ROOT or output.is_relative_to(ROOT) or ROOT.is_relative_to(output):
        raise ValueError("Keep the source export outside the working repository.")
    if output.exists():
        marker = output / MANIFEST
        if not output.is_dir() or marker.is_symlink() or not marker.is_file():
            raise ValueError("Destination already exists and is not a managed export.")
        if json.loads(marker.read_text()) != scan(output):
            raise ValueError("Previous export was changed. Choose another destination to preserve it.")
    with tempfile.TemporaryDirectory(prefix="remo-source-", dir=output.parent) as temporary:
        staging = Path(temporary) / "release"
        staging.mkdir()
        for name in members():
            target = staging / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(substitutions(name, safe_file(name).read_bytes()))
        readme = "tools/open_source_README.md" if (ROOT / "tools/open_source_README.md").is_file() else "README.md"
        (staging / "README.md").write_bytes(safe_file(readme).read_bytes())
        inventory = scan(staging)
        (staging / MANIFEST).write_text(json.dumps(inventory, indent=2) + "\n")
        previous = Path(temporary) / "previous"
        if output.exists():
            output.rename(previous)
        try:
            staging.rename(output)
        except OSError:
            if previous.exists():
                previous.rename(output)
            raise
    print(f"Exported {len(inventory)} files to {output}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    args = parser.parse_args()
    export(args.output)


if __name__ == "__main__":
    main()
