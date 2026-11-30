import base64
import json
import sqlite3
import sys

path = sys.argv[1]
con = sqlite3.connect(f"file:{path.replace(chr(92), '/')}?immutable=1", uri=True)
rows = []
for host, name, enc, expires in con.execute(
    "select host_key,name,encrypted_value,expires_utc from cookies "
    "where host_key like '%doubao%' order by host_key,name"
):
    rows.append(
        {
            "host": host,
            "name": name,
            "enc": base64.b64encode(enc).decode(),
            "expires": expires,
        }
    )
print(json.dumps(rows))
