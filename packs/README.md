<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Discipline content packs

These v1 JSON files provide editable starting points for rank systems, programs,
class tags, and round timers. They contain original data assembled from public grading facts and
common round formats; they include no technique syllabus, promotion requirements, or copied curriculum.

A pack's `name` and `summary` are English. A pack may also carry them in other
languages as `translations`, an object keyed by a language tag listed in
`locales/languages.json` (not `en`), each entry holding a non-empty `name` and
`summary`: `"translations": { "pt-BR": { "name": "...", "summary": "..." } }`. The
setup wizard's pack list reads the catalog (`GET /api/content-packs/catalog`), which
answers in the language named by the `X-Setup-Language` header the wizard sends (the
catalog is served before any gym or sign-in, so it has no other language to read), and
falls back to the English text for a language the pack has no entry for or when no
listed language is named. The timer presets in **Settings → Timers** name and sort
each pack in the request's language, with the same fallback to English; other screens
show the English name. Translations change only that text: pack IDs and everything a
pack applies stay the same, and the names of its ranks, programs, tags and timer
presets are not translated. The shipped packs have `pt-BR` text, following
`locales/pt-BR/GLOSSARY.md`.

A pack may list `timerPresets`, ready-made round timers staff can start a new timer
from in **Settings → Timers**. Each has an `id` unique in its pack, a `name`, the
number of `rounds`, and in seconds `roundSeconds` (10 to 3600), `restSeconds` (0 to
600), `prepSeconds` (the get-ready countdown, 0 to 60) and `warningSeconds` (0 to 60,
shorter than the round), with at most 50 rounds. Presets are plain round and rest
facts to edit, not a syllabus; applying a pack creates no timers.

Ranks and sub-ranks appear in progression order. IDs are stable within each pack.
A rank's base grade means no stripe or degree; its sub-ranks represent subsequent
stripes or degrees. Programs reference rank systems in the same pack.

Each martial arts pack (BJJ, judo, karate, taekwondo and Muay Thai) ships two
programs: an adult program and a kids program, each on its own rank system (Muay
Thai has none).
**Fundamentals** and **All Levels** are class tags in these packs, not programs: they
describe a class's level, like **Gi** and **No-Gi**, so a member's belt is kept once,
in their adult or kids program.

A gym that applied the BJJ, judo, karate or Muay Thai pack before keeps its
programs, ranks, promotions and visits: applying the pack again adds only the records the gym lacks. The gym
then sees the new adult and kids programs and the two new class tags next to the
programs it already had (the former **Fundamentals** and **All Levels** programs,
such as **Judo Fundamentals**), which stay as they were and can be deactivated or
renamed. Reapplying fails with a name conflict if the gym already has a program of
its own named like a new one, such as **Judo**.

Each `color` is a representative display swatch, not an official color
specification. Names retain the full description of multicolor belts because the
v1 format stores one color per rank.

- **BJJ:** adult and youth belt order follows the
  [IBJJF graduation system](https://ibjjf.com/graduation-system).
  White through brown adult belts have four optional stripes; black has six
  degrees before the separate coral and red belts. Youth stripe schemes vary,
  so the youth system supplies belt ranks without imposing a stripe scheme.
  The age labels describe the systems, not eligibility for every belt.
  **BJJ** uses the adult system and **Kids BJJ** the youth one.
- **Judo:** the kyu progression follows
  [Judo Canada's grading page](https://judocanada.org/grading/): white (6th kyu),
  yellow, orange, green, blue, and brown (1st kyu). Each "+" intermediate belt
  (white-yellow through blue-brown) is a sub-rank of the kyu below it. Dan belt
  colors follow the
  [IJF's belt history](https://www.ijf.org/news/show/the-belt-myth-and-reality-of-an-essential-symbol).
  Other federations use different kyu colors, so gyms can rename ranks and
  change their colors after applying the pack. **Judo** uses this system and
  **Kids Judo** uses the junior one, named for ages 15 and under. It follows the
  [Judo Canada national kyu grading syllabus](https://judocanada.org/wp-content/uploads/2021/08/2021-06-25-National-Kyu-Grading-Syllabus-EN.pdf)
  (June 2021), whose "Judo Canada junior kyu grade system" applies to judoka 15
  years old and younger. It lists the same eleven kyu levels as the adult system
  (6th kyu white through 1st kyu brown, with the "+" intermediate belts) and then
  1st dan; the pack keeps them as the adult system does, with the "+" belts as
  sub-ranks.
- **Karate:** a generic starting point using a color order common in North
  American schools: white (9th kyu), yellow, orange, green, blue, purple, then
  brown for 3rd through 1st kyu, followed by ten black-belt dan grades. No single
  federation defines this sequence; karate associations and styles each set their
  own, so gyms can rename ranks and change their colors after applying the pack.
  **Karate** uses this system. **Kids Karate** uses a kids' system (ages 4 to
  15) with the same color order through 1st kyu and no dan grades: no federation
  publishes one junior ladder for North American schools (junior systems vary by
  association, many with extra half steps or stripes), so it stops at the kyu
  belts and gyms add their own junior black belt or intermediate steps.
- **Taekwondo:** the Kukkiwon and World Taekwondo ladder. Ten geup grades, white
  (10th) to red with a black stripe (1st), come before black belt; schools set their
  own geup colors, so this is a common order to rename or recolor as needed.
  **Taekwondo** continues to 1st through 9th dan. **Kids Taekwondo** continues to
  1st through 4th poom, the junior black belt, shown as a red-and-black belt. The
  pack's rule for moving from one to the other is Kukkiwon's: from age 15 a 1st,
  2nd or 3rd poom holder becomes the dan of the same number, and a 4th poom holder
  becomes 4th dan from age 18 (the grade periods and minimum ages are listed in
  British Taekwondo's
  [Kukkiwon grading guide](https://www.britishtaekwondo.org.uk/wp-content/uploads/2024/07/UK-Kukkiwon-Office-Dan-Grading-process-guide.pdf)).
  Nothing moves on its own: once the certificate is issued, staff record that dan
  for the member in the **Taekwondo** program. The sparring timer preset is three
  2-minute rounds with a 1-minute rest.
- **Muay Thai:** this starting point has no rank system, and ships **Muay Thai**
  and **Kids Muay Thai** programs.
  [Rajadamnern Stadium describes traditional and modern grading approaches](https://rajadamnern.com/blog/ranking-system-in-muay-thai/).
  Gyms using an association's Khan or armband scheme can configure their own grades.
- **Functional fitness:** this starting point has no rank system. Programs and
  class tags describe training formats rather than athlete grades.

The program names and class tags are suggestions for organizing classes; they
are not federation endorsements or prescribed training plans.
