# Hindi legal and compliance wording: review sheet

`docs/hindi-legal-review.csv` lists 518 UI messages whose Hindi (hi) wording is legal, consent, privacy, data-protection, deletion, retention, breach, guardian-consent, suspension, billing/GST or proctoring related. A native Hindi speaker should review them before launch.

The CSV is UTF-8 with a BOM, so Excel shows Devanagari correctly. Columns: File, Key, English, Hindi, Why it needs review, Reviewer correction, Reviewer notes. The sheet is generated from `apps/web/src/locales/*.hi.ts` and the paired `*.en.ts` files; nothing in the locale files was changed to produce it.

## Groups covered

| File                                | Rows | Content                                                                                    |
| ----------------------------------- | ---- | ------------------------------------------------------------------------------------------ |
| a-comply                            | 149  | Compliance registers: data requests, consent, retention, erasure                           |
| s-privacy                           | 81   | Learner privacy page: consents, guardian, data requests                                    |
| a-orgadm                            | 110  | Organisation deletion/export, support access, compliance posture, FERPA/COPPA declarations |
| a-ident                             | 52   | Breach register and breach notice                                                          |
| billing                             | 42   | Payment, subscription, GST details, invoices                                               |
| a-people                            | 16   | Under-18 flag and guardian consent, suspended status                                       |
| o-flow                              | 16   | Public guardian consent and withdrawal pages, consent gate                                 |
| o-operator                          | 20   | Deleted organisations, suspension, trial read-only state                                   |
| o-site                              | 8    | Public privacy claims, registration terms                                                  |
| s-learn                             | 10   | Proctoring and monitoring disclosures                                                      |
| x-apierror                          | 6    | Suspension, trial ended, payment lapsed, support read-only                                 |
| t-assess, t-teach, t-builder, plans | 8    | Proctoring settings, grading policy, plan assignment                                       |

## What to check

1. **Legal accuracy.** The Hindi must say the same thing as the English: deadlines (for example the 72-hour breach notice), who must consent, what is deleted or kept, and whether an action can be undone.
2. **Formality and honorific level.** Use a consistent respectful register (आप, not तुम) in all user-facing text. Notices to parents and guardians should be formal.
3. **Terms of art.** Decide for each term whether to use the formal term or plain words, and use it everywhere. Examples: data fiduciary vs. "डेटा का न्यासी" or a plain phrase; data principal vs. "डेटा प्रमुख" or "जिसका डेटा है वह व्यक्ति"; consent, erasure, retention, breach, Data Protection Board. Prefer wording used in the DPDP Act's official Hindi text where one exists.
4. **Placeholders.** Every `{name}`, `{count}`, `{date}` and similar token must appear unchanged in the Hindi, including spelling and braces. Rows containing placeholders are marked in the "Why" column. Bold markers (`**`) and `.one`/`.other` plural pairs must also stay consistent.
5. **Tone.** Suspension, payment and deletion messages should be clear and polite, not accusatory.

## How corrections are applied

1. The reviewer writes the corrected Hindi in the "Reviewer correction" column. Leave it blank where the text is fine.
2. A developer edits the matching key's value in `apps/web/src/locales/<file>.hi.ts`. Do not edit the key or the English file.
3. Keep every placeholder exactly as it was.
4. Run the tests from `apps/web`:

   ```
   npx vitest run
   ```

   The locale tests check that every key exists in both languages and that placeholders match.

5. Commit the locale change with the reviewer's name or date in the message, so it is clear the wording was reviewed.
