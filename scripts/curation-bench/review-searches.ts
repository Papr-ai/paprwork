// Frozen tool-free planning samples. Data only; never pass these strings to a shell.
// Cwd replaced by an app/job key or the malformed relative suffix. Keys supply synthetic roots.
export type Sample = [
  scope: "app" | "job" | "invalid",
  command: string,
  firstPatternTerm: string,
];
export const opus: Sample[] = [
  ["app", `rg -n -i "thesis|score" --type ts`, "thesis"],
  [
    "app",
    String.raw`rg -n -i "score|cached|stale|memo|\b17\b" sort.ts view.ts list.ts data.ts`,
    "score",
  ],
  ["app", `rg -n -i "skip(ped)?|exclude|status" --type ts`, "skip"],
  ["app", `rg -n -i "csv|export|batch|download|blob" --type ts`, "csv"],
  [
    "app",
    String.raw`rg -n -i "keydown|keyup|keypress|addEventListener\(['\"]key|e\.key|metaKey|ctrlKey|preventDefault" --type ts`,
    "keydown",
  ],
  [
    "app",
    `rg -n -i "cache|localStorage|sessionStorage|init|hydrate|rubric" boot.ts app.ts data.ts sheet.ts role.ts`,
    "cache",
  ],
  [
    "app",
    `rg -n -i "draft|indirect|via|route|forward|double.?opt" intros.ts introbody.ts`,
    "draft",
  ],
  [
    "app",
    `rg -n -i "recipient|to:|send|body|template|draft" --type ts`,
    "recipient",
  ],
  [
    "job",
    `rg -n -i "smtp|sendmail|send_|mail|email|notify|dry.?run" --type py`,
    "smtp",
  ],
  [
    "job",
    `rg -n -i "decision|overwrite|exists|if not|already|skip|upsert|write|update" --type py`,
    "decision",
  ],
  [
    "app",
    `grep -rnEi --include='*.ts' --exclude-dir=node_modules --exclude-dir=dist 'outreach|stage|pipeline|funnel' .`,
    "outreach",
  ],
  [
    "app",
    String.raw`grep -rnEi --include='*.ts' --exclude-dir=node_modules --exclude-dir=dist 'savedList|listIds?|lists?\b|membership|addToList|listName' .`,
    "savedList",
  ],
  [
    "app",
    String.raw`grep -rnEi --include='*.ts' --exclude-dir=node_modules --exclude-dir=dist 'rating|score|stars?\b|toFixed|Math\.round' .`,
    "rating",
  ],
  [
    "app",
    String.raw`grep -rnEi --include='*.ts' --exclude-dir=node_modules --exclude-dir=dist '\.sort\(|sortBy|compare|localeCompare|orderBy' .`,
    "sort",
  ],
];
export const neon: Sample[] = [
  [
    "app",
    `rg -n -i "thesis|score" --glob '*.ts' -g '!node_modules' . | head -80`,
    "thesis",
  ],
  [
    "app",
    String.raw`rg -n "\.score\b|thesisScore|sortBy|localeCompare|a\.score|b\.score|toFixed|cache" sort.ts view.ts list.ts data.ts app.ts filters.ts`,
    "score",
  ],
  ["app", `rg -n -i "skip|skipped|csv|export|batch" --glob '*.ts' .`, "skip"],
  [
    "app",
    String.raw`rg -n -i "skip|status|decision|filter\(|csv|download|Blob" filters.ts list.ts data.ts view.ts app.ts sheet.ts`,
    "skip",
  ],
  [
    "app",
    String.raw`rg -n "keydown|keyup|keypress|addEventListener\(['\"]key|onkeydown|hotkey|shortcut|e\.key|event\.key|preventDefault" --glob '*.ts' .`,
    "keydown",
  ],
  [
    "app",
    `rg -n -i "rubric|cache|cached|init|boot|localStorage|sessionStorage|hydrate|load" boot.ts app.ts data.ts view.ts role.ts sheet.ts`,
    "rubric",
  ],
  [
    "app",
    `rg -n -i "draft|route|routed|indirect|via|recipient|forward|broker|connector" intros.ts introbody.ts data.ts app.ts view.ts`,
    "draft",
  ],
  [
    "app",
    `rg -n -i "introbody|draft|body|subject|selectedDraft|recipient|to:|send" --glob '*.ts' .`,
    "introbody",
  ],
  [
    "invalid",
    `rg -n -i "overwrite|decision|decisions|exists|skip|dry.?run|--force|preserve|merge|update" --glob '*.py' .`,
    "overwrite",
  ],
  [
    "job",
    `rg -n -i "smtp|sendmail|send_mail|send_email|mail|email|gmail|ses|sendgrid|mailgun|--send|allow_send|no.?send" --glob '*.py' .`,
    "smtp",
  ],
  [
    "app",
    `grep -rnIiE --include='*.ts' --exclude-dir=node_modules --exclude-dir=.git '(stage|outreach|pipeline)' . | grep -iE '(list|lists|listId|savedList|membership)' | head -100`,
    "stage",
  ],
  [
    "app",
    String.raw`grep -rnIiE --include='*.ts' --exclude-dir=node_modules --exclude-dir=.git '(savedList|listIds|lists\b|listId|listName|memberOf|addToList|inList)' . | head -100`,
    "savedList",
  ],
  [
    "app",
    String.raw`grep -rnIiE --include='*.ts' --exclude-dir=node_modules --exclude-dir=.git '(rating|score|stars)' . | grep -iE '(sort|compare|orderBy|toFixed|round|Math\.|display|format|render)' | head -100`,
    "rating",
  ],
  [
    "app",
    String.raw`grep -rnIE --include='*.ts' --exclude-dir=node_modules --exclude-dir=.git '(\.sort\(|localeCompare|sortBy|sortKey|sortField|function .*(rating|Rating)|const .*(rating|Rating).*=)' . | head -100`,
    "sort",
  ],
];
// Separately hand-sanitized shapes from a review session. Never export real turns, workspaces or source.
export const session = [
  [
    "batch exclusion",
    `grep -rnE "'(new|review|batch|skipped)'" --include=*.ts . | grep -v '^./jobs' | cut -c1-200 | head -20`,
    "batch",
  ],
  [
    "membership vs stage",
    String.raw`grep -n "tabs(\|inList(\|data-filter\|role\b" app.ts boot.ts *.ts | cut -c1-200`,
    "inList",
  ],
  [
    "stored vs displayed score",
    String.raw`grep -n "fit_score\|thesis\|fitScore" *.ts | cut -c1-220 | head -30; python3 - <<'EOF'
# Opaque script body; rg -i not_a_search .
EOF`,
    "fit_score",
  ],
  [
    "rubric keys",
    `grep -nE 'keydown|keyup|Escape|focus' search.ts actions.ts role.ts; grep -n 'data-' view.ts | head -16`,
    "keydown",
  ],
  [
    "preserve decisions",
    `grep -En 'status|approved|sent|direct|pending' ask*.ts sheet.ts direct.ts | cut -c1-195 | head -65`,
    "approved",
  ],
  [
    "draft recipient",
    String.raw`grep -rnE '\.via\b|viaUrl|row\.email|mailto|toEmail|recipient' --include=*.ts . | grep -v node_modules | cut -c1-220`,
    "recipient",
  ],
  ["job guard", `grep -rn -A3 -B1 'dry_run' --include='*.py' .`, "dry_run"],
] as const;
