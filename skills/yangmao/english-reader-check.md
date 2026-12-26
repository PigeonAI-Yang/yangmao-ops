# Public English release check

The editor who publishes or revises a live article or tool owns this check in the same task. Batch changes may share one complete walk; verify each target against its intended copy individually. No timer, new approval step or public write is part of this check.

From the project root run the [read-only checker](../../scripts/check-english-site.py) with the target identity and a fresh receipt path in the existing task evidence directory (create its parent first):

- Article: `python -X utf8 scripts/check-english-site.py --article SLUG --receipt PATH.json`.
- Tool: `python -X utf8 scripts/check-english-site.py --tool "EXACT_PROJECT_URL" --receipt PATH.json`.
- For a full walk without a single target, omit both target flags. Never hard-code yesterday's counts as the expected inventory.

Start at [the public English homepage](https://ymtuan.live/en/). Follow Blog or Tools to the changed item, including on-site tutorial links. Inspect what the reader sees: compare the English facts, cost units, conditions, labels, illustrations and source links against the release input. Check a source link changed in this revision opens the intended official document; prefer a verified English equivalent and label an intentional Chinese-only source. Original brand names and the explicit Chinese language switch are expected. For articles, switch to Chinese and back to the same article. For changes to shared navigation also exercise search, mobile navigation and the English 404 return link in a browser.

The checker follows rendered links, checks text and accessibility labels for Chinese, detects accidental language exits and missing anchors, and supplements the home walk from the sitemap. It compares Chinese public article slugs with actual English articles and reciprocal links, and both tool directories by project identity. Equal counts alone do not pass. An operator must still check translation accuracy, images and external source destinations; a successful HTTP status cannot establish these.

On a missing or stale translation, name the slug or project URL, correct through its authorized editorial workflow, rerun and store the receipt. Stop affected requests on an access challenge or rate limit. Send the checked/missing counts and remaining blocker if any; never report a partial walk as passed. Do not exercise affiliate redirects, private orders, payments or sales.
