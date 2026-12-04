// =========================================
// Auto-embed YouTube links in Markdown / MDX
//
// A YouTube link that sits ALONE on its own line becomes an embedded
// player. Links inside a sentence stay normal links.
//
//   Here's the clip:
//
//   https://youtu.be/VIDEO_ID        <- becomes a player
//
// Works with youtu.be, youtube.com/watch?v=, /shorts/ and /embed/ links.
// Uses YouTube's privacy-enhanced player (no cookies until play).
// =========================================

const YOUTUBE = /^https?:\/\/(?:www\.|m\.)?(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/))([\w-]{11})(?:[?&#].*)?$/;

const WRAPPER_CLASS = "video-embed";
const IFRAME_ALLOW = "accelerometer; encrypted-media; gyroscope; picture-in-picture";

/** If a paragraph is nothing but a YouTube URL, return the video ID. */
function youtubeIdFromParagraph(node) {
  if (node.type !== "paragraph" || node.children.length !== 1) return null;
  const child = node.children[0];

  let url = null;
  if (child.type === "text") url = child.value.trim();
  if (child.type === "link") {
    // Only bare links (text = the URL itself), not [custom text](url)
    const text = child.children.map((c) => c.value ?? "").join("").trim();
    if (text === child.url || text === "") url = child.url;
  }
  const match = url?.match(YOUTUBE);
  return match ? match[1] : null;
}

function embedSrc(id) {
  return `https://www.youtube-nocookie.com/embed/${id}`;
}

/** Plain Markdown (.md): a raw HTML block. */
function htmlNode(id) {
  return {
    type: "html",
    value:
      `<div class="${WRAPPER_CLASS}"><iframe src="${embedSrc(id)}" title="YouTube video" ` +
      `loading="lazy" allow="${IFRAME_ALLOW}" allowfullscreen></iframe></div>`,
  };
}

/** MDX (.mdx): raw HTML isn't allowed, so build JSX elements instead. */
function mdxNode(id) {
  const attr = (name, value) => ({ type: "mdxJsxAttribute", name, value });
  return {
    type: "mdxJsxFlowElement",
    name: "div",
    attributes: [attr("className", WRAPPER_CLASS)],
    children: [
      {
        type: "mdxJsxFlowElement",
        name: "iframe",
        attributes: [
          attr("src", embedSrc(id)),
          attr("title", "YouTube video"),
          attr("loading", "lazy"),
          attr("allow", IFRAME_ALLOW),
          attr("allowFullScreen", null),
        ],
        children: [],
      },
    ],
  };
}

export default function remarkYoutube() {
  return (tree, file) => {
    const isMdx = String(file?.path ?? file?.history?.at(-1) ?? "").endsWith(".mdx");

    const walk = (parent) => {
      if (!parent.children) return;
      parent.children = parent.children.map((node) => {
        const id = youtubeIdFromParagraph(node);
        if (id) return isMdx ? mdxNode(id) : htmlNode(id);
        walk(node);
        return node;
      });
    };
    walk(tree);
  };
}
