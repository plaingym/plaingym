<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Your website's design

The gym website can look the way you want. You give it one stylesheet (CSS), with the images and fonts it uses,
and the app keeps everything else: the pages, your classes and prices, and the join, trial and portal links. You
don't need to write the CSS yourself: an AI assistant can, from the design kit. CSS can't add content; for that,
see [your own HTML](#your-own-html).

Owners and admins do this in **Settings → Website design**. It changes only the website's pages (`/`, `/programs`,
`/schedule`, `/plans`, `/coaches`, `/contact` and your own extra pages), never the join, trial and drop-in pages,
the portal or the admin.

## From the design kit to your website

1. **Get your content in first.** Add your logo, photos and texts under **Settings → Website**, and your
   programs, classes, memberships and coaches as usual. The kit copies the pages as they are when you download it.
2. **Download design kit.** You get `website-design-kit.zip`. Unpack it:

   | File | What it is |
   | :--- | :--- |
   | `README.md` | Short instructions and a prompt to paste, in the language you use the admin in. |
   | `site.css` | The stylesheet to edit: your draft's, else your published one, else an empty file. |
   | Images and fonts | The files that design holds, beside `site.css`. |
   | `pages/*.html` | A copy of each website page with your gym's content, as **Preview the draft** shows it: your extra pages are `pages/p-<address>.html`. |
   | `structure-contract.json` | The class names a stylesheet can rely on. |
   | `reference/` | The default theme and the styles the app adds around yours, to read. Don't upload them. |

   The kit holds what your public website shows and your design's own files: no member data and no passwords or keys.
3. **Ask an AI assistant.** Attach `site.css`, the `pages` folder, `structure-contract.json` and the `reference`
   folder, paste the prompt from `README.md`, and describe the look you want in its last line. Save the CSS you get
   back over `site.css`.
4. **Look at it on your computer.** Open `pages/home.html` in a browser: it uses the `site.css` beside it. Make
   the window narrow (or use your browser's phone view, 360 px wide) and check every page. Photos and the logo load
   from your website, so photos show only while the website is on.
5. **Upload.** In **Settings → Website design**, upload new images and fonts first (under **Images and fonts**),
   then `site.css` (**Upload a stylesheet**). Nothing on your website changes yet: this is a draft.
6. **Read the warnings.** The app keeps the stylesheet and lists what is worth a look (see below). Paste them back
   to the assistant if you want them fixed, and upload the result.
7. **Preview the draft**, on a phone and on a computer. The preview's menu stays in the preview, so you can check
   every page, your extra pages included, and it shows your colors and photos even while the website is off.
8. **Publish.** Your website uses the design from now on. **Roll back** restores the design you published before,
   and **Reset to default** returns the website to its built-in look. A draft needs a stylesheet or some of your own
   HTML to publish: one with only files and a loading choice would change nothing.

## Choosing how it loads

**Add to the default theme** keeps the built-in styles and loads yours after them: good for colors, fonts and a few
details. **Replace the default theme** keeps only a small base, so your stylesheet must style every part. The kit
follows the draft's choice: its page copies and its prompt say which one it is.

## Your own HTML

The same draft can hold your own HTML for the header, the footer and the home page's banner, and up to 10 extra
pages at `/p/<address>`, each listed in the website's menu in the order shown on the panel (**Move up** and **Move down** change it in the
draft). Upload each as an `.html` file in **Settings →
Website design**; preview, publish, roll back and reset carry them with the stylesheet. Placeholders such as
`{{gym.phone}}` and `{{links.join}}`, and blocks such as `{{schedule}}` and `{{plans}}`, fill in your details and
the app's own lists, so prices, classes and links stay current. Scripts, forms, frames and other active content
are refused. The [full rules](../apps/server/src/modules/website/README.md#html) list every placeholder and what
is allowed.

The design kit's page copies show your HTML as **Preview the draft** does: the draft's header, footer and banner
(the published ones when there is no draft), and a copy of each extra page, with the menu leading between the
copies. Your HTML itself is changed here, not in the kit: the kit's prompt asks the assistant for CSS only. A
stylesheet may style the class and ID names your own HTML uses; the warnings below leave those out.

## Warnings and refusals

A **warning** never stops you. There are two kinds:

* **A name the website doesn't promise.** A selector such as `.hero` or `#prices` names a class or ID that is not in
  the [structure contract](../apps/server/src/modules/website/README.md#structure-contract) and that your draft's
  own HTML doesn't use, so it may style nothing, or stop working after an update. Use the `pg-` names, your own
  HTML's names, or plain elements such as `h1` and `a`. You also get this warning for `.pg-source`, the strip
  holding the [Source code link](#the-source-code-link): the app styles it, so your rules do nothing to it.
* **Text that may be hard to read.** A rule states both a text color and a background color whose contrast is under
  WCAG AA (4.5 to 1, or 3 to 1 for large text). Only colors stated together in one rule can be checked: check the
  rest by eye.

A stylesheet is **refused**, and nothing from it is kept, when it uses `@import`, names an address that isn't one of
your uploaded files (`@namespace`'s `url()` is fine: it loads nothing, and neither does text in quotes), fills an
image function (`image-set()`, `image()`, `cross-fade()`) from `var()`, `env()`, `attr()` or a custom function (use `url()` with
your file there instead), uses `expression()`, `behavior` or `-moz-binding`, writes a name with an escape, holds
`</style`, names the app's [own cascade layer](#the-source-code-link), has a CSS error or is over 200 KB. Rules or
brackets nested hundreds of levels deep can't be read either, and are reported as a CSS error with no line.
Images (PNG, JPEG, WebP) and WOFF2 fonts: at most 40 files, 2 MB each and 5 MB in all.

The check can get stricter in a later release. If your saved or published stylesheet no longer passes it, the
Design panel says so with the reason, and your website loads none of that stylesheet's styles until you upload a
fixed one (and publish it). Pages saved by a newer version of the app that this version can't read are listed in
the panel with **Remove** only; they still count toward the limit of 10 pages.

## The Source code link

The app's license asks that visitors can reach the **Source code** link. Once your design has a stylesheet, the
link moves from the footer to a thin strip at the very end of each page. The app styles the strip, so your
stylesheet can't restyle or hide it, and you don't need to style it. A stylesheet that names the app's cascade
layer, `pg-source-guard`, is refused. If your layout puts the end of the page above or beside the screen
(negative margins, a reversed or sideways `body`), the strip stays at the screen's edge instead, so the link may
show where the page opens rather than at its end.

For the same reason, a few things don't follow your stylesheet:

* on `html` and `body`, vertical overflow is always visible, and containment, offsets (`top`, `left` and the
  like), clipping, masks, `zoom`, `z-index`, `transform-style` and `writing-mode` don't apply (you can still write
  parts of the page vertically); both are at least a screen tall;
* `body` always has `position: relative`, so an element you place with `position: absolute` is measured from `body`,
  not from the page, unless something closer has a position; `html` has no position and no columns;
* the `::before` and `::after` of `html` and `body` are drawn behind the page, so use another element for an overlay
  on top of it; those of `html` always have `position: fixed`;
* `html` and `body` have no scroll buttons or scroll markers (other elements can), and `head` is never shown;
* a transition from one page to the next (`@view-transition`) runs each of its animations once, for half a
  second, with no delay.

On phones, the open menu scrolls inside itself so that the strip never covers its last entries; your stylesheet can
give the menu panel (`.pg-menu-panel`) another `max-height` or `overflow`. A panel you place over the whole screen
isn't limited: leave 45 px free at its end, since the strip is drawn over it on a short page.

The strip can't protect the link from everything. CSS that makes the whole page invisible or untouchable, leaves it
no room (a scrollbar as wide as the screen), or moves `body` or the room inside it (with padding, say) off screen,
hides the strip too, even if it moves the content back. Keeping the link visible is your responsibility as the gym,
above all if you run a modified version of the app.

## Your font on the other screens

A WOFF2 font you uploaded to the design can also be the heading or body font of the join, trial and drop-in pages,
the member portal, the kiosk and the gym's displays: choose it under **Settings → Gym details → Brand**, where it
is listed with **(uploaded)** beside the bundled fonts. The app keeps its own copy for those screens, so changing or
discarding the design doesn't change them. Use only fonts whose license lets you publish them on your website.
