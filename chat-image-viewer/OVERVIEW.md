Chat Image Viewer enhances image viewing in Paseo conversations with a lightbox overlay and a right-side split comparison panel. It works alongside Beautiful Chat as well as Paseo's built-in Markdown renderer without modifying either.

On desktop and web, clicking an image in the chat timeline opens a lightbox with mouse-wheel zoom, drag panning, Fit/100% toggles, image download, and an action to send the image to the right-side split panel. Hovering an image also reveals quick buttons for lightbox zoom and split view.

The right-side split panel stays beside your chat so you can keep talking while inspecting images. It supports workspace/local image paths, HTTPS URLs, and inline `data:image` URIs, locks onto your selected image when new images arrive (showing a top banner instead of switching automatically), and includes a thumbnail strip for quick comparison.

Requires Paseo 0.19.2 or later. Local image files up to 25 MB are read from the daemon host through a plugin RPC.
