const { captureArticle, captureOriginal, cleanedText, requestExtraction, validateExtraction } = require('./extractor');

function createIntake({ store, crawl, preprocess, maxChars, extract = requestExtraction }) {
  return async function intake({ source, url, endpoint, signal, loadPost, fromSnapshot, kind = 'auto' }) {
    signal?.throwIfAborted();
    if (!endpoint) return { status: 'endpoint_unavailable' };
    const id = store.claim({ source, url, kind, model: endpoint.model, parentId: fromSnapshot?.id });
    if (!id) return { status: 'already_attempted' };
    let phase = 'capture';
    try {
      let snapshot;
      if (fromSnapshot) {
        snapshot = { title: fromSnapshot.title, pageUrl: fromSnapshot.page_url || url, heading: fromSnapshot.subject_heading, text: fromSnapshot.text_snapshot,
          originalText: fromSnapshot.original_text, candidates: JSON.parse(fromSnapshot.candidates_json) };
      } else {
        const post = await (loadPost ? loadPost() : crawl(url));
        signal?.throwIfAborted();
        if (!post.rawContent || post.httpStatus >= 400) throw new Error('No usable article');
        const pageUrl = post.pageUrl || url;
        const article = captureArticle(post.rawContent);
        const original = captureOriginal(article.html, pageUrl);
        snapshot = { title: post.title || '', pageUrl, heading: article.heading, ...original, text: cleanedText(preprocess(article.html, source.id, maxChars) || '') };
      }
      store.setSnapshot(id, snapshot);
      if (!snapshot.text.trim()) throw new Error('Empty content');
      phase = 'extraction';
      const extracted = await extract(snapshot, endpoint, signal);
      signal?.throwIfAborted();
      const projects = validateExtraction(extracted, snapshot);
      phase = 'storage';
      store.complete(id, projects);
      return { id, status: 'completed', projects: projects.length };
    } catch {
      const status = signal?.aborted ? 'canceled' : 'failed';
      store.finish(id, status, status === 'failed' ? `${phase}_failed` : null);
      signal?.throwIfAborted();
      return { id, status, error: `${phase}_failed` };
    }
  };
}

module.exports = { createIntake };
