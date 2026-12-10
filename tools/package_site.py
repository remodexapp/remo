"""Assemble the isolated Elysium static site and optional local agent kit."""
import json
import argparse
import tempfile
import hashlib
import re
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile


ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "app"
OUTPUT = ROOT / "dist" / "remo-ely.zip"


def checked_members(package_path, names):
    with ZipFile(package_path, "w", ZIP_DEFLATED) as package:
        for name in names:
            file = ROOT / name
            if file.resolve() != file or not file.is_file():
                raise ValueError(f"Invalid package member {name}")
            if "migration" in file.parts or "robinhood-reference" in file.parts:
                raise ValueError(f"Historical migration input cannot be packaged: {name}")
            package.write(file, name)


def build_agent_kit():
    """Bundle the local-first agent tools with the active ELY chain identity."""
    manifest = json.loads((APP / "private-markets.json").read_text())
    config = json.loads((APP / "chain-config.json").read_text())
    active = config.get("status") == "active" and config.get("deployment", {}).get("ready") is True
    markets = manifest.get("markets")
    if manifest.get("chainId") != 99901 or not isinstance(markets, dict) or (bool(markets) != active):
        raise ValueError("ELY package must match its activation status and verified manifest")
    if any(entry.get("referenceType") != "hypercore-spot-v1" or not entry.get("referenceOracle") or not entry.get("referenceRelay") for entry in markets.values()):
        raise ValueError("Incomplete native reference release")
    names = [
        "tools/private_agent.mjs", "tools/private_agent.md", "tools/session_state.mjs",
        "tools/daily_strategy.mjs", "tools/agent_bridge.mjs", "tools/admission_private.mjs",
        "tools/private_sponsor.mjs", "tools/admission.mjs", "tools/admission.md", "tools/reference_policy.mjs", "tools/admission_limits.mjs",
        "app/chain-config.js", "app/chain-config.json", "app/private-markets.json",
        "app/elysium-market.json", "app/private-stock-catalog.json", "app/private-market-config.js",
        "app/private-hub-scope.js", "app/holder-utility.js", "app/holder-utility.json",
        "app/private-hub-contracts.json", "app/elysium-contracts.json", "app/vendor/ethers-6.17.0.js",
        "app/vendor/ethers-LICENSE.md",
    ]
    kit = APP / "agent-kit.zip"
    with tempfile.TemporaryDirectory(dir=APP) as staging:
        temp = Path(staging) / kit.name
        checked_members(temp, names)
        temp.replace(kit)
    return kit


def site_files():
    config = json.loads((APP / "chain-config.json").read_text())
    manifest = json.loads((APP / "private-markets.json").read_text())
    if config.get("chainId") != 99901 or manifest.get("chainId") != 99901:
        raise ValueError("Site inputs must use Elysium chain 99901")
    if config.get("status") != "predeployment" and not config.get("deployment", {}).get("ready"):
        raise ValueError("Invalid ELY deployment status")

    yield build_agent_kit()
    for folder, allowed in ((ROOT / "assets", {".css", ".js", ".json", ".mp4", ".png", ".svg", ".woff", ".woff2", ".txt"}),
                            (APP, {".html", ".css", ".js", ".json", ".md"})):
        for file in sorted(folder.rglob("*")):
            if not file.is_file() or file.suffix not in allowed:
                continue
            relative = file.relative_to(ROOT)
            if any(part in {"local", "vendor-cache", "migration"} for part in relative.parts):
                continue
            if file.name in {"agent-kit.zip", "package.json"}:
                continue
            if file == ROOT / "assets" / "new-leaf-mark.png":
                continue
            if "robinhood-reference" in relative.parts or file.name.startswith("robinhood-"):
                continue
            yield file
    for name in ("index.html", "styles.css", "home.js"):
        yield ROOT / name


def refresh_module_versions():
    page = APP / "index.html"
    html = page.read_text()
    match = re.search(r'(<script type="importmap">)(.*?)(</script>)', html, re.S)
    if not match:
        raise ValueError("Missing application import map")
    mapping = json.loads(match.group(2))
    for file in APP.glob("*.js"):
        key = "./" + file.name
        mapping["imports"][key] = key + "?v=" + hashlib.sha256(file.read_bytes()).hexdigest()[:12]
    html = html[:match.start(2)] + json.dumps(mapping, separators=(",", ":")) + html[match.end(2):]
    # An entry script and its imported copy must resolve to the same URL, or side effects run twice.
    html = re.sub(r'(<script type="module" src=")(\./[^"?]+\.js)(?:\?[^"<>]*)?("[^>]*>)',
                  lambda item: item.group(1) + mapping["imports"].get(item.group(2), item.group(2)) + item.group(3), html)
    page.write_text(html)


def server_files():
    yield from site_files()
    for file in sorted((ROOT / "tools").iterdir()):
        if file.suffix not in {".mjs", ".py", ".md"} or any(term in file.name for term in (".test.", "fixture", "browser_check", "local_")):
            continue
        if file.stem == "session_agent":
            continue
        yield file
    yield from (file for file in sorted((ROOT / "ops" / "ely-dev").rglob("*")) if file.is_file() and "__pycache__" not in file.parts)
    for file in (ROOT / "protocol" / "src").glob("*.sol"):
        if file.name.startswith("Elysium") or file.name == "HyperCorePriceRelay.sol":
            yield file
    for name in ("README.md", "protocol/ELYSIUM.md", "REMO_RELEASE.md"):
        if (ROOT / name).is_file():
            yield ROOT / name


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--preview",action="store_true",help="validate and list ELY package members without writing the site archive")
    parser.add_argument("--server",action="store_true",help="include ELY runtime tools and disabled operations templates")
    args=parser.parse_args()
    refresh_module_versions()
    output=OUTPUT.with_name("remo-ely-server.zip") if args.server else OUTPUT
    files=server_files if args.server else site_files
    OUTPUT.parent.mkdir(exist_ok=True)
    if args.preview:
        names=[file.relative_to(ROOT).as_posix() for file in files()]
        print("ELY package preview (agent-kit.zip refreshed):")
        print("\n".join(names))
        return
    with tempfile.TemporaryDirectory(dir=OUTPUT.parent) as staging:
        temp = Path(staging) / output.name
        names = [file.relative_to(ROOT).as_posix() for file in files()]
        checked_members(temp, names)
        temp.replace(output)
    print(output)


if __name__ == "__main__":
    main()
