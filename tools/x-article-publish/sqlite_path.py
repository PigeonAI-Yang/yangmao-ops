# sqlite_path.py：薄壳链 Python/SQLite 的跨进程路径契约。
# Windows Rust canonicalize 可能产生 extended-length path（\\?\J:\... 或
# \\?\UNC\server\share\...）。Python sqlite3 不能把这类前缀放进 URI；服务端与
# 薄壳脚本统一先还原成普通 Win32 路径。
import os
import re
from urllib.parse import quote


def shell_compatible_path(path):
    value = os.fspath(path)
    unc_prefix = "\\\\?\\UNC\\"
    drive_prefix = "\\\\?\\"
    if value.startswith(unc_prefix):
        return "\\\\" + value[len(unc_prefix):]
    if value.startswith(drive_prefix):
        return value[len(drive_prefix):]
    return value


def sqlite_readonly_uri(path):
    value = shell_compatible_path(path).replace("\\", "/")
    if re.match(r"^[A-Za-z]:/", value):
        value = "/" + value
    if value.startswith("/"):
        return "file://" + quote(value, safe="/:") + "?mode=ro"
    return "file:" + quote(value, safe="/:") + "?mode=ro"
