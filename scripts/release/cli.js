'use strict';
const { repo, command, git, validate, fromTree } = require('./plan');

function options(argv) {
  const flags = new Set(['--dry-run', '--rehearse', '--full']);
  const rest = argv.filter(a => !flags.has(a));
  const preview = argv.includes('--dry-run'),
    rehearse = argv.includes('--rehearse');
  if (rest.length > 1 || (!rest.length && !preview && !rehearse))
    throw Error('Specify a version, --dry-run or --rehearse');
  return {
    version: rest.length ? validate(rest[0]) : undefined,
    preview,
    full: argv.includes('--full') || rehearse,
    publish: !preview && !rehearse,
  };
}
async function main(argv) {
  if (argv.length === 2 && argv[0] === '--vm') return require('./desktop').desktop(argv[1]);
  if (argv.includes('--help')) {
    console.log(
      'npm run release -- X.Y.Z [--full] [--dry-run]\nnpm run release -- --rehearse [X.Y.Z]\nnpm run release -- --vm RUN_ID\nAn explicit version publishes on success unless --dry-run or --rehearse is set.',
    );
    return;
  }
  const opts = options(argv);
  if (opts.preview) {
    console.log('Preview only, including uncommitted changes. No workflow, tag or publication.');
    console.log(fromTree(opts));
    return;
  }
  if (git('branch', '--show-current') !== 'main' || git('status', '--porcelain'))
    throw Error('Commit your changes on main first.');
  const sha = git('rev-parse', 'HEAD');
  if (command('gh', 'api', 'repos/' + repo + '/commits/main', '--jq', '.sha') !== sha)
    throw Error('Local main must match the pushed main commit.');
  const selected = fromTree(opts);
  const local = process.platform === 'win32' && selected.windows;
  const result = command(
    'gh',
    'workflow',
    'run',
    'release.yml',
    '--repo',
    repo,
    '--ref',
    'main',
    '-f',
    'expected_sha=' + sha,
    '-f',
    'version=' + selected.version,
    '-f',
    'publish=' + opts.publish,
    '-f',
    'full=' + opts.full,
    '-f',
    'local_vm=' + local,
  );
  console.log(result);
  console.log(
    'Dispatched ' +
      (opts.publish ? 'publication of v' + opts.version : 'a non-publishing rehearsal') +
      ' for ' +
      sha +
      '. Track it at https://github.com/' +
      repo +
      '/actions/workflows/release.yml',
  );
  if (local) {
    const id = result.match(/\/actions\/runs\/(\d+)/)?.[1];
    if (!id) throw Error('Use npm run release -- --vm RUN_ID with the new Actions run.');
    await require('./desktop').desktop(id);
  }
}
if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
module.exports = { options };
