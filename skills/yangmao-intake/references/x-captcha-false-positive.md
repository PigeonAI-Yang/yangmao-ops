# Record an X List CAPTCHA correction or verified recovery

Use the signed-in, already open List and its retained receipts. If current post text reproduces the old detector's false CAPTCHA result, record a false positive. If that post text is no longer present but a later read-only observation proves the same account and List are working, record access recovery instead. A recovery does not reclassify the old event. Login, refusal, rate-limit, and other challenge receipts retain their existing recovery procedure.

The fixed intake operator retains exclusive use of port 9368. On the currently open tab, with no reload or navigation, save the updated inspector's observation. Use a fresh filename and preserve the original inspection:

    $env:PYAIREADER_BROWSER_CDP = 'http://127.0.0.1:9368'
    pyaireader x-inspect --text-chars 2500 --pretty |
      Out-File 'docs/operations/runs/2026-11-27/x-captcha-scope-recheck.json' -Encoding utf8 -NoClobber

Independently verify that this is the same signed-in List, the old broad text check reports CAPTCHA, the scoped check reports no stop, and the marker is confined to verified post content. If the old marker is no longer reproducible or the view shows any protection, do not record a false positive on this evidence.

For the November 27 incident, register only the identified episode:

    python -B -X utf8 scripts/yangmao-first-pass.py record-x-captcha-false-positive --date 2026-11-27 --stop-receipt 2026-11-27-list-2082167563086151821-morning-002926-8f3532ee.json --view-receipt x-captcha-scope-recheck.json
    python -B -X utf8 scripts/yangmao-first-pass.py status --date 2026-11-27 --round morning

If the current List changed and both detector results are clear, use the original view with the CAPTCHA words and the later view from port 9368. Both views must show the account handle in the signed-in navigation, the right List, a rendered post and no dialog. Use the later observation's timestamp; do not invent a timestamp or detector result for an older artifact.

For the retained November 27 normal view:

    python -B -X utf8 scripts/yangmao-first-pass.py record-x-captcha-recovered --date 2026-11-27 --stop-receipt 2026-11-27-list-2082167563086151821-morning-002926-8f3532ee.json --prior-view-receipt x-captcha-current-view.json --view-receipt x-captcha-view-fixed-085638.json
    python -B -X utf8 scripts/yangmao-first-pass.py status --date 2026-11-27 --round morning

The registration hashes the original files and leaves them intact. It affects only that archived stop. If status shows no remaining X access stop, the fixed intake operator can resume the existing morning run. It retains the original window and skips Lists already proven complete. Neither type of receipt establishes coverage.
