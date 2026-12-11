// SPDX-License-Identifier: AGPL-3.0-only
// GitHub's release endpoints as update.sh and the app's update check read them, for deploy/test/updater-sidecar.mjs:
// HTTPS on port 443 with a test certificate for github.com and api.github.com. It lists the release tags in
// DIR/releases.json (read on every request, so the test publishes a release by rewriting it) and serves a listed
// release's files from DIR/download/TAG/. An unlisted tag has no files, as on GitHub.
//
//   node github-stand-in.mjs DIR     DIR holds tls.key, tls.pem, releases.json and download/
import { createReadStream, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';

const directory = process.argv[2];
if (!directory) throw new Error('Usage: node github-stand-in.mjs DIR');
/** The listed release tags: vX.Y.Z only. */
const listed = () => JSON.parse(readFileSync(join(directory, 'releases.json'), 'utf8')).filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag));
const parts = (tag) => tag.slice(1).split('.').map(Number);
const newer = (a, b) => {
  const [x, y] = [parts(a), parts(b)];
  for (let at = 0; at < 3; at += 1) if (x[at] !== y[at]) return x[at] > y[at];
  return false;
};
// The one repository it stands in for: the default RELEASE_REPOSITORY that update.sh and the app read.
const repository = 'plaingym/plaingym';
const release = (tag) => ({ tag_name: tag, name: tag, draft: false, prerelease: false,
  html_url: `https://github.com/${repository}/releases/tag/${tag}` });

createServer({ key: readFileSync(join(directory, 'tls.key')), cert: readFileSync(join(directory, 'tls.pem')) }, (request, response) => {
  const url = new URL(request.url ?? '/', 'https://github.com');
  const send = (status, body) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(body);
  };
  // Only letters, digits and URL punctuation reach the log.
  console.log(`${request.method === 'GET' ? 'GET' : 'other'} ${`${url.pathname}${url.search}`.replace(/[^\w./?=&-]/g, '_')}`);
  try {
    if (url.pathname === `/repos/${repository}/releases/latest`) {
      const latest = listed().reduce((best, tag) => (!best || newer(tag, best) ? tag : best), null);
      return latest ? send(200, JSON.stringify(release(latest))) : send(404, '{"message":"Not Found"}');
    }
    if (url.pathname === `/repos/${repository}/releases`) {
      return send(200, JSON.stringify(Number(url.searchParams.get('page') ?? '1') === 1 ? listed().map(release) : []));
    }
    const match = /^\/plaingym\/plaingym\/releases\/download\/(v\d+\.\d+\.\d+)\/([\w.-]+)$/.exec(url.pathname);
    // The tag and the file name come from the listing and the release's folder, never from the request itself.
    const tag = match && listed().find((one) => one === match[1]);
    const name = tag && readdirSync(join(directory, 'download', tag)).find((one) => one === match[2]);
    if (tag && name) {
      const file = join(directory, 'download', tag, name);
      const size = statSync(file, { throwIfNoEntry: false });
      if (size?.isFile()) {
        response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': size.size });
        createReadStream(file).pipe(response);
        return undefined;
      }
    }
    return send(404, '{"message":"Not Found"}');
  } catch (error) {
    console.error(error);
    return send(500, '{"message":"Server Error"}');
  }
}).listen(443, () => console.log('The GitHub stand-in listens on 443.'));
