"""Install and manage the WhatsApp bridge from your signed-in Mac desktop."""
import argparse
import base64
import getpass
import hashlib
import json
import os
from pathlib import Path
import platform
import plistlib
import re
import resource
import secrets
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import uuid
import warnings

SOURCE = Path(__file__).resolve().parents[1]
ROOT = Path.home() / "Library/Application Support/ChatGPT WhatsApp"
AGENTS = Path.home() / "Library/LaunchAgents"
LABEL = "local.chatgpt.whatsapp."
DOMAIN = f"gui/{os.getuid()}"
CLIENT = "https://github.com/openclaw/wacli/releases/download/v0.31.0/wacli_0.31.0_darwin_arm64.tar.gz"
ARCHIVE_SHA256 = "94210577de74639d34f463d84adc44b07d9b75c46043a981efbe70d2a39a275e"
MODULES = ("__init__.py", "actions.py", "agent.py", "client.py", "reader.py")


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def check_path(path, directory=False):
    info = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    require(kind(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o022,
            "Unexpected file ownership, permissions or symlink. Check the installation.")


def verify():
    for folder in (ROOT, ROOT / "store", ROOT / "transfers", ROOT / "bridge"):
        check_path(folder, directory=True)
        require(not folder.stat().st_mode & 0o077, "The bridge folders must be private.")
    for name in ("wacli", "Transport", "Link", "manage.py", "python-path"):
        check_path(ROOT / name)
    for name in MODULES:
        check_path(ROOT / "bridge" / name)
    for name in ("Transport", "Link"):
        subprocess.run(["/usr/bin/codesign", "--verify", "--strict", ROOT / name], check=True)


def install_client(temp, folder):
    archive = temp / "client.tar.gz"
    subprocess.run(["/usr/bin/curl", "-q", "--proto", "=https", "--proto-redir", "=https",
                    "-fsSL", "--max-time", "120", "-o", archive, CLIENT], check=True)
    with archive.open("rb") as stream:
        require(hashlib.file_digest(stream, "sha256").hexdigest() == ARCHIVE_SHA256,
                "Downloaded wacli archive did not match the pinned checksum.")
    binary = folder / "wacli"
    with tarfile.open(archive, "r:gz") as package:
        entry = package.getmember("wacli")
        require(entry.isfile(), "Unexpected archive member.")
        with package.extractfile(entry) as src, binary.open("xb") as dst:
            shutil.copyfileobj(src, dst)
    binary.chmod(0o700)
    require(subprocess.check_output([binary, "--version"]).strip() == b"wacli 0.31.0",
            "Unexpected wacli version.")


def install():
    require(platform.machine() == "arm64", "The pinned client requires Apple silicon and native Python.")
    require(not os.path.lexists(ROOT), "A bridge already exists. Preserve its Keychain item and store.")
    require(len(os.fsencode(ROOT / "store/.send.sock")) < 104, "Home directory path too long for sync.")
    for kind in ("sync", "agent"):
        require(not os.path.lexists(plist(kind)) and not loaded(kind), "Existing login job found.")
    ROOT.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=ROOT.parent) as directory:
        temp = Path(directory)
        folder = temp / "bridge-install"
        for name in ("bridge", "store", "transfers"):
            (folder / name).mkdir(mode=0o700, parents=True)
        install_client(temp, folder)
        for name in MODULES:
            shutil.copyfile(SOURCE / "bridge" / name, folder / "bridge" / name)
        shutil.copyfile(__file__, folder / "manage.py")
        (folder / "python-path").write_text(sys.executable)
        for name, source in (("Transport", "bridge"), ("Link", "scripts")):
            binary = folder / name
            subprocess.run(["/usr/bin/xcrun", "--sdk", "macosx", "swiftc", "-O",
                            "-module-cache-path", temp / "cache", "-swift-version", "5",
                            "-target", "arm64-apple-macosx13.0",
                            *(["-parse-as-library"] if name == "Transport" else []),
                            SOURCE / source / (name + ".swift"), "-o", binary], check=True)
            subprocess.run(["/usr/bin/codesign", "--sign", "-", "--force", "--timestamp=none",
                            "--identifier", LABEL + name.lower(), binary], check=True)
            subprocess.run(["/usr/bin/codesign", "--verify", "--strict", binary], check=True)
        require(not os.path.lexists(ROOT), "Bridge folder already exists.")
        folder.rename(ROOT)
    print("Installed. Enroll this Mac with the private Site before linking your phone.")


def origin(site):
    label = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
    if len(site) > 261 or not re.fullmatch(rf"https://(?:{label}\.)+chatgpt\.site", site):
        raise argparse.ArgumentTypeError("Expected a private ChatGPT Site origin with no path or query.")
    return site


def make_device():
    return {"device": str(uuid.uuid4()), "key": base64.b64encode(secrets.token_bytes(32)).decode("ascii")}


def unique(items):
    result = dict(items)
    require(len(result) == len(items), "Duplicate enrollment field.")
    return result


def encode_enrollment(site, value):
    require(isinstance(value, dict) and set(value) == {"origin", "device", "key", "token", "owner"}
            and value["origin"] == site and all(isinstance(v, str) and v for v in value.values()),
            "Enrollment fields or destination do not match.")
    # The signed transport validates every field before adding the Keychain item.
    data = json.dumps(value, ensure_ascii=True, separators=(",", ":")).encode()
    require(len(data) <= 16384, "Enrollment too large.")
    return data + b"\n"


def enroll(site, piped):
    if piped:
        require(stat.S_ISFIFO(os.fstat(sys.stdin.fileno()).st_mode), "Use a private input pipe.")
        raw = sys.stdin.buffer.read(16385)
        require(len(raw) <= 16384, "Enrollment too large.")
        value = json.loads(raw, object_pairs_hook=unique)
    else:
        require(sys.stdin.isatty(), "Use a private terminal or --stdin with a private pipe.")
        warnings.simplefilter("error", getpass.GetPassWarning)
        print("Verify your private Site before entering credentials", site)
        device = json.loads(getpass.getpass("BRIDGE_DEVICE JSON (hidden) > "), object_pairs_hook=unique)
        require(isinstance(device, dict) and set(device) == {"device", "key"}, "Invalid device record.")
        value = dict(device, origin=site, owner=getpass.getpass("BRIDGE_OWNER (hidden) > "),
                     token=getpass.getpass("Site service token (hidden) > "))
    # The transport only adds a new record, never overwrites an existing one.
    subprocess.run([ROOT / "Transport", "enroll"], input=encode_enrollment(site, value), check=True)
    print("Enrollment stored in Keychain.")


def launch(*args):
    return subprocess.run(["/bin/launchctl", *args], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL, timeout=20).returncode == 0


def job(kind):
    return DOMAIN + "/" + LABEL + kind


def loaded(kind):
    return launch("print", job(kind))


def plist(kind):
    return AGENTS / (LABEL + kind + ".plist")


def config(kind, send):
    if kind == "sync":
        command = [str(ROOT / "wacli"), "--store", str(ROOT / "store"), "sync", "--follow",
                   "--presence-mode", "quiet", "--refresh-contacts", "--refresh-groups"]
    else:
        python = (ROOT / "python-path").read_text()
        command = [python, "-IBS", str(ROOT / "manage.py"), "serve"]
        if send:
            command.append("--allow-send")
    return {
        "Label": LABEL + kind, "ProgramArguments": command, "WorkingDirectory": str(ROOT),
        "RunAtLoad": True, "KeepAlive": True, "ThrottleInterval": 30, "Umask": 0o077,
        "StandardOutPath": "/dev/null", "StandardErrorPath": "/dev/null",
        "EnvironmentVariables": {"WACLI_MEDIA_ROOTS": str(ROOT / "transfers")},
    }


def known_job(kind, send=None):
    path = plist(kind)
    if not os.path.lexists(path):
        require(not loaded(kind), "A different service already uses this label.")
        return False
    check_path(AGENTS, directory=True)
    check_path(path)
    if kind == "agent":
        check_path(ROOT, directory=True)
        check_path(ROOT / "python-path")
    current = plistlib.loads(path.read_bytes())
    require(current in (config(kind, True), config(kind, False)), "Unexpected login job.")
    require(send is None or current == config(kind, send), "Stop the bridge before changing send policy.")
    return True


def stop():
    # Recognize both configurations before touching either job.
    installed = [kind for kind in ("agent", "sync") if known_job(kind)]
    for kind in installed:
        if loaded(kind):
            require(launch("bootout", job(kind)), "Could not stop " + kind)
        plist(kind).unlink()
    print("Login jobs removed. The linked device, archive and Keychain enrollment remain.")


def local_status():
    from bridge.actions import Inbox
    from bridge.client import Client
    from bridge.reader import Reader
    client = Client(ROOT)
    client.deadline = int(time.time() * 1000) + 12000
    status = Inbox(Reader(ROOT / "store/wacli.db"), client).run("connection_status", {})
    return {key: status[key] for key in ("connected", "read_access")}


def link():
    require(not loaded("sync") and not loaded("agent"), "Stop the bridge before linking.")
    if not local_status()["read_access"]:
        env = {k: os.environ[k] for k in ("HOME", "TMPDIR", "LANG", "PATH") if k in os.environ}
        subprocess.run([ROOT / "Link"], cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
        require(local_status()["read_access"], "Initial sync did not finish. Check status before retrying.")
    print("WhatsApp linked. Run scripts/bridge start to enable read-only access.")


def start(send):
    require(local_status()["read_access"], "Link your phone and finish the initial sync first.")
    AGENTS.mkdir(mode=0o700, exist_ok=True)
    check_path(AGENTS, directory=True)
    existing = {kind: known_job(kind, send) for kind in ("sync", "agent")}
    created, started = [], []
    try:
        for kind in ("sync", "agent"):
            path = plist(kind)
            if not existing[kind]:
                with path.open("xb") as stream:
                    created.append(path)
                    plistlib.dump(config(kind, send), stream)
            if not loaded(kind):
                require(launch("bootstrap", DOMAIN, str(path)), "Could not load " + kind + ". Check status.")
                started.append(kind)
    except BaseException:
        # Preserve pre-existing jobs, including a sync already running at login.
        for kind in reversed(started):
            require(launch("bootout", job(kind)), "Incomplete startup. Run scripts/bridge stop.")
        for path in created:
            path.unlink()
        raise
    for _ in range(15):
        if local_status()["connected"]:
            return
        time.sleep(1)
    raise SystemExit("Login jobs loaded. Check status after the client connects.")


def parse_args(argv=None):
    parser = argparse.ArgumentParser(prog="scripts/bridge", description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("install", help="download the pinned client and build the Mac helpers")
    commands.add_parser("generate-device", help="write a fresh BRIDGE_DEVICE record to a private pipe")
    setup = commands.add_parser("enroll", allow_abbrev=False, help="add a private Site enrollment to Keychain")
    setup.add_argument("origin", type=origin)
    setup.add_argument("--stdin", action="store_true", help="read the full enrollment from a private pipe")
    commands.add_parser("link", help="show a WhatsApp QR code in a local window")
    begin = commands.add_parser("start", allow_abbrev=False, help="start sync and the agent at login and now")
    begin.add_argument("--allow-send", action="store_true", help="allow reviewed sends with a send-enabled relay")
    commands.add_parser("status", help="check enrollment and local connection flags")
    commands.add_parser("stop", help="stop sync and the agent and remove their login jobs")
    return parser.parse_args(argv)


def main():
    os.umask(0o077)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    require(sys.version_info >= (3, 11), "Use Python 3.11 or later.")
    worker = Path(__file__).resolve() == ROOT / "manage.py"
    if not worker:
        args = parse_args()
        if args.action == "generate-device":
            require(stat.S_ISFIFO(os.fstat(sys.stdout.fileno()).st_mode), "Pipe to a trusted secret manager.")
            print(json.dumps(make_device(), separators=(",", ":")))
            return
    require(sys.platform == "darwin" and os.getuid() == os.geteuid() != 0, "Use a Mac desktop without sudo.")
    if worker:
        require(sys.argv[1:] in (["serve"], ["serve", "--allow-send"]), "Use scripts/bridge.")
        verify()
        sys.path.insert(0, str(ROOT))
        from bridge.agent import run
        return run(ROOT, "--allow-send" in sys.argv)
    require(os.getuid() == os.stat("/dev/console").st_uid, "Use the signed-in desktop account.")
    if args.action == "install":
        return install()
    if args.action == "stop":
        return stop()
    verify()
    sys.path.insert(0, str(ROOT))
    if args.action == "enroll":
        return enroll(args.origin, args.stdin)
    enrolled = subprocess.run([ROOT / "Transport", "status"], stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL).returncode == 0
    if args.action != "status":
        require(enrolled, "Enroll this Mac first or verify Keychain access.")
        if args.action == "link":
            return link()
        start(args.allow_send)
    print(json.dumps(dict(local_status(), enrolled=enrolled, sync_loaded=loaded("sync"),
                          agent_loaded=loaded("agent"))))


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, TypeError, KeyError, RecursionError, EOFError, subprocess.SubprocessError,
            plistlib.InvalidFileException, tarfile.TarError, getpass.GetPassWarning):
        sys.exit("Bridge command failed. Check the installation, permissions and input format.")
