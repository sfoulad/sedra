website studio: live preview (off by default)

- Website Studio (MCP Apps view, draft): live preview of the draft and published website on phone, tablet and desktop, in English and Arabic, with automatic layout checks. New read capability `website.preview_render` (additive). Nothing is published by the view; assistants without widget support keep the text results and the private preview link. Off by default: only synthetic test businesses listed in `WEBSITE_STUDIO_QA_BUSINESSES` (Core; unset means nobody) get the view and the page rendering.
