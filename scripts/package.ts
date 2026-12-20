// Build a reproducible release ZIP from the tested HEAD commit using `git archive`
// (honoring `.gitattributes` `export-ignore` rules) while blocking accidental secret files.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath, URL } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
process.chdir(root)

const rawGit = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' })
const git = (...args: string[]) => rawGit(...args).trim()

const FORBIDDEN_PATTERNS: RegExp[] = [
  /(^|\/)\.env($|\.)/i,
  /(^|\/)\.dev\.vars(?!\.example$)/i,
  /(^|\/)worker\.txt$/i,
  /(^|\/)seat\d+\.txt$/i,
  /(^|\/)(worker|workshop)-secrets\.json$/i,
  /\.(pem|key|crt|p12)$/i,
]

function build() {
  if (git('rev-parse', '--show-prefix') !== '') {
    throw Error('リポジトリのルートディレクトリで実行してください。')
  }
  const commit = git('rev-parse', '--verify', 'HEAD')
  const pkg: unknown = JSON.parse(git('show', `${commit}:package.json`))
  const version = pkg && typeof pkg === 'object' && 'version' in pkg ? pkg.version : null
  if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw Error('package.json の version を 0.4.0 のように指定してください。')
  }
  const tag = `v${version}`
  const args = process.argv.slice(2)
  if (args.length > 1 || (args.length === 1 && args[0] !== tag)) {
    throw Error(`タグ名は package.json に合わせて ${tag} にしてください。`)
  }
  if (git('status', '--porcelain', '--untracked-files=no')) {
    throw Error('追跡中のファイルに未コミットの変更があります。配布前に内容を確認してください。')
  }

  // Verify every tracked object is a normal file blob and no secret files are committed.
  const tracked = rawGit('ls-tree', '-rz', '--full-tree', commit).split('\0').filter(Boolean)
  const nonBlobs = tracked.filter((row) => !/^100(644|755) blob /.test(row))
  if (nonBlobs.length > 0) {
    throw Error(`通常ファイル以外のオブジェクトが含まれています:\n${nonBlobs.join('\n')}`)
  }
  const paths = tracked.map((row) => row.slice(row.indexOf('\t') + 1))
  const forbidden = paths.filter((p) => FORBIDDEN_PATTERNS.some((re) => re.test(p)))
  if (forbidden.length > 0) {
    throw Error(`秘密情報と思われるファイルが追跡されています:\n${forbidden.join('\n')}`)
  }

  const archive = `clinic-booking-kit-${tag}.zip`
  mkdirSync('dist', { recursive: true })
  execFileSync('git', [
    'archive',
    '--format=zip',
    '--prefix=clinic-booking-kit/',
    `--output=dist/${archive}`,
    commit,
  ])
  const digest = createHash('sha256')
    .update(readFileSync(`dist/${archive}`))
    .digest('hex')
  writeFileSync(`dist/${archive}.sha256`, `${digest}  ${archive}\n`)
  console.log(`配布用ZIPを作成しました。 dist/${archive}`)
}

try {
  build()
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
