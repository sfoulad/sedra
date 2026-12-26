website studio: artwork and media

- Core and MCP gateway, additive. New capabilities: media.import_attachment (an image from the chat, as a ChatGPT file argument), media.crop, website.media.slots (draft and published image per slot) and website.media.assign (one chosen image to one draft slot, English and Arabic alternative text, if_revision, nothing published). These four are off unless the business is on the Website Studio synthetic QA allowlist.
- Image uploads and imports accept PNG, JPEG, WebP and AVIF, checked by content; GIF and TIFF are no longer accepted. A declared image type must match the file.
- media.replace_in_draft changes image fields only. Draft validation accepts images of the licensed platform library.
- Contract: docs/contracts/website-studio-artwork.md.
