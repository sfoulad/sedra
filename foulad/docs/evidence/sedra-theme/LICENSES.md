# Sedra theme default photographs: sources and licences

Owner decision (2026-12-02): the default hero and banner photographs of the Sedra theme must be free, commercially
licensed photographs or original assets, verified for our use (default imagery reused across many merchants'
storefronts on the platform, not resold as stock), without identifiable people, logos, trademarks or brand products.
No paid subscription and no image-generation API was used.

## Sources considered

| Source | Result |
| --- | --- |
| Unsplash (unsplash.com) | Not used directly. Its website, including the licence page, answers automated clients with an anti-bot proof-of-work challenge (HTTP 401, Anubis) and its search API needs a key, so the current licence text could not be read and photos could not be verified from this environment. We did not bypass the challenge. |
| Pexels (pexels.com) | Not used. The licence page answers automated requests with HTTP 403. |
| Wikimedia Commons, files tagged CC0 | Used. Each file page states its licence and author in machine-readable metadata (API `extmetadata`: `LicenseShortName` = CC0, `Artist`), with no access restriction. |

Many CC0 files on Commons are photographs that were published by Unsplash and dedicated to the public domain (file titles
end in "(Unsplash)"). We rely on the CC0 dedication stated on each Commons file page, not on the Unsplash licence.
Residual risk for the owner: we did not independently verify the original publication terms at Unsplash for each photo;
if you want that confirmed, a person should open each source page below once.

## Licence: CC0 1.0 Universal (public domain dedication)

URL: https://creativecommons.org/publicdomain/zero/1.0/ (read 2026-12-02). Excerpt:

> You can copy, modify, distribute and perform the work, even for commercial purposes, all without asking permission.
> ... In no way are the patent or trademark rights of any person affected by CC0, nor are the rights that other persons may
> have in the work or in how the work is used, such as publicity or privacy rights. ... When using or citing the work, you
> should not imply endorsement by the author or the affirmer.

Our use (a default image inside a commerce platform's theme, shown on many merchants' storefronts, modified by cropping and
WebP conversion, not sold as stock photography) is within what CC0 permits. Because CC0 leaves publicity, privacy and
trademark rights untouched, every image was reviewed by eye and excluded when it showed an identifiable person, a logo, a
trademark or a brand product. Attribution is not required; photographers are named below as a courtesy and for provenance.

## Images (15 photographs, 5 files each)

Each photograph is cut into a wide desktop crop (`-d-`, 16:7; widths 480, 960, 1600) and a portrait mobile crop (`-m-`,
4:5; widths 480, 960), WebP quality 76, from Commons renditions 1920 to 2400 px wide. Files and a machine-readable
`manifest.json`: `apps/media/platform/sedra-theme/`; served from `media.sedra.one/media/platform/sedra-theme/`.

| Image | Commons file | Source page | Photographer | Licence |
| --- | --- | --- | --- | --- |
| `cafe-hero` | Oradea coffee cup (Unsplash).jpg | <https://commons.wikimedia.org/wiki/File:Oradea_coffee_cup_(Unsplash).jpg> | Brigitte Tohm brigittetohm | CC0 |
| `cafe-banner-1` | Pen in a white cup (Unsplash).jpg | <https://commons.wikimedia.org/wiki/File:Pen_in_a_white_cup_(Unsplash).jpg> | Gaelle Marcel gaellemm | CC0 |
| `cafe-banner-2` | Two Hands Cafe latte art (Unsplash).jpg | <https://commons.wikimedia.org/wiki/File:Two_Hands_Cafe_latte_art_(Unsplash).jpg> | Drew Coffman drewcoffman | CC0 |
| `retail-hero` | A Kiss of Pink (Unsplash).jpg | <https://commons.wikimedia.org/wiki/File:A_Kiss_of_Pink_(Unsplash).jpg> | Brooke Lark brookelark | CC0 |
| `retail-banner-1` | Large ceramic bottles (Unsplash).jpg | <https://commons.wikimedia.org/wiki/File:Large_ceramic_bottles_(Unsplash).jpg> | Jessica Ruscello jruscello | CC0 |
| `retail-banner-2` | Plants on wooden shelf (Unsplash).jpg | <https://commons.wikimedia.org/wiki/File:Plants_on_wooden_shelf_(Unsplash).jpg> | Anete Lūsiņa anete_lusina | CC0 |
| `beauty-hero` | Focus-blossom-shot (Unsplash).jpg | <https://commons.wikimedia.org/wiki/File:Focus-blossom-shot_(Unsplash).jpg> | kazuend kazuend | CC0 |
| `beauty-banner-1` | Meeru Island Resort and Spa, Maldives (Unsplash).jpg | <https://commons.wikimedia.org/wiki/File:Meeru_Island_Resort_and_Spa,_Maldives_(Unsplash).jpg> | Syd Sujuaan sydsujuaan | CC0 |
| `beauty-banner-2` | Hand crafted soap (Unsplash).jpg | <https://commons.wikimedia.org/wiki/File:Hand_crafted_soap_(Unsplash).jpg> | Kristina Balić daisyk9 | CC0 |
| `services-hero` | Leather notebook (Unsplash).jpg | <https://commons.wikimedia.org/wiki/File:Leather_notebook_(Unsplash).jpg> | Kelly Jean kellyjean | CC0 |
| `services-banner-1` | Neglected office plants (Unsplash).jpg | <https://commons.wikimedia.org/wiki/File:Neglected_office_plants_(Unsplash).jpg> | Sam X samx | CC0 |
| `services-banner-2` | 15A Hanover St interior (Unsplash).jpg | <https://commons.wikimedia.org/wiki/File:15A_Hanover_St_interior_(Unsplash).jpg> | Breather breather | CC0 |
| `fashion-hero` | Women's clothes store (Unsplash).jpg | <https://commons.wikimedia.org/wiki/File:Women%27s_clothes_store_(Unsplash).jpg> | Hannah Morgan hannahmorgan7 | CC0 |
| `fashion-banner-1` | Pink fabric (Unsplash).jpg | <https://commons.wikimedia.org/wiki/File:Pink_fabric_(Unsplash).jpg> | Jazmin Quaynor jazminantoinette | CC0 |
| `fashion-banner-2` | Tortoise glasses (Unsplash).jpg | <https://commons.wikimedia.org/wiki/File:Tortoise_glasses_(Unsplash).jpg> | Keilidh Ewan keilidhewan | CC0 |

Review notes: no identifiable people, no logos or brand products in any of the 15 photographs. `services-hero` shows a
notebook embossed "2017" (a year, not a mark). `beauty-banner-1` shows a small fish in clear water. All photographs are
decorative defaults with empty alt text until the merchant describes or replaces them.

## Replacing and removing

Each default is an ordinary media reference in the website configuration (`image_url` and `image_mobile_url` of the hero and
the two banners); a merchant or the Website Studio replaces it with their own upload, and a merchant's photo always wins.
Product photographs are the merchant's own; a product without one shows the theme's neutral placeholder.

## Hosting

Static WebP files on the existing media Worker (R2) under a platform-owned prefix; no new infrastructure or paid service.
Needs a media Worker deploy (a new ingest rule for `media/platform/sedra-theme/`) and one run of
`tools/media/upload-sedra-theme-photos.mjs` with the ingest token (operator).
