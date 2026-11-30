// Builders for X GraphQL objects in the current (2025+) shape: a user's handle and name
// live in `core`, not `legacy`. Real captured responses (Settings → Diagnostics →
// export) should replace these over time; the builders keep the tests readable.

let nextId = 1000;
export const id = () => String(nextId += 1);

export function user(handle, { name = handle, legacyOnly = false } = {}) {
  const restId = id();
  return legacyOnly
    ? { __typename: "User", rest_id: restId, legacy: { screen_name: handle, name } }
    : { __typename: "User", rest_id: restId, core: { screen_name: handle, name, created_at: "Mon Jan 01 00:00:00 +0000 2018" }, legacy: { followers_count: 10 } };
}

export function tweet({
  statusId = id(),
  author,
  text = "",
  replyTo = null,
  conversationId = null,
  media = [],
  quoted = null,
  reposted = null,
  likes = 0,
  noteText = "",
  isExpandable = false,
  truncated = false,
  birdwatchPivot = null,
  article = null,
  card = null,
  urls = [],
  quotedPermalink = null
}) {
  return {
    __typename: "Tweet",
    rest_id: statusId,
    core: { user_results: { result: author } },
    legacy: {
      id_str: statusId,
      full_text: text,
      created_at: "Wed Oct 01 12:00:00 +0000 2025",
      conversation_id_str: conversationId ?? replyTo?.conversationId ?? statusId,
      in_reply_to_status_id_str: replyTo?.statusId ?? undefined,
      in_reply_to_screen_name: replyTo?.handle ?? undefined,
      favorite_count: likes,
      truncated: truncated || undefined,
      entities: { urls, media },
      extended_entities: media.length ? { media } : undefined,
      quoted_status_id_str: quoted ? quoted.rest_id : undefined,
      quoted_status_permalink: quotedPermalink || undefined,
      retweeted_status_result: reposted ? { result: reposted } : undefined
    },
    note_tweet: (noteText || isExpandable)
      ? {
        is_expandable: isExpandable || undefined,
        note_tweet_results: noteText ? { result: { text: noteText, entity_set: { urls: [] } } } : undefined
      }
      : undefined,
    birdwatch_pivot: birdwatchPivot || undefined,
    article: article ? { article_results: { result: article } } : undefined,
    card: card ? { legacy: { binding_values: card } } : undefined,
    quoted_status_result: quoted ? { result: quoted } : undefined
  };
}

export function videoEntity(mediaId, { sourceStatusId = "", sourceUser = null } = {}) {
  return {
    id_str: mediaId,
    media_key: `13_${mediaId}`,
    type: "video",
    media_url_https: `https://pbs.twimg.com/amplify_video_thumb/${mediaId}/img/abc.jpg`,
    url: "https://t.co/vid",
    source_status_id_str: sourceStatusId || undefined,
    additional_media_info: sourceUser ? { source_user: { user_results: { result: sourceUser } } } : undefined,
    video_info: {
      duration_millis: 42000,
      variants: [
        { content_type: "video/mp4", bitrate: 832000, url: `https://video.twimg.com/amplify_video/${mediaId}/vid/avc1/640x360/x.mp4` }
      ]
    }
  };
}

export function photoEntity(mediaId, name) {
  return {
    id_str: mediaId,
    media_key: `3_${mediaId}`,
    type: "photo",
    media_url_https: `https://pbs.twimg.com/media/${name}.jpg`,
    url: "https://t.co/pic"
  };
}

/** A TweetDetail response: entries in X's order (ancestors, focal, conversation threads). */
export function tweetDetail({ ancestors = [], focal, replies = [] }) {
  const entry = (t, entryId) => ({ entryId, content: { itemContent: { tweet_results: { result: t } } } });
  const entries = [
    ...ancestors.map((t) => entry(t, `tweet-${t.rest_id}`)),
    entry(focal, `tweet-${focal.rest_id}`),
    ...replies.map((t) => ({
      entryId: `conversationthread-${t.rest_id}`,
      content: { items: [{ item: { itemContent: { tweet_results: { result: t } } } }] }
    }))
  ];
  return { data: { threaded_conversation_with_injections_v2: { instructions: [{ type: "TimelineAddEntries", entries }] } } };
}
