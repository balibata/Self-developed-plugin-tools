#!/usr/bin/env python3
"""Package this extension into a VSIX without npm / vsce.

usage: python3 build_vsix.py            -> slurm-jobs-monitor-<version>.vsix
A VSIX is a zip with [Content_Types].xml, extension.vsixmanifest and the
extension files under extension/.
"""
import json
import os
import sys
import zipfile
from xml.sax.saxutils import escape, quoteattr

ROOT = os.path.dirname(os.path.abspath(__file__))
# Files/dirs shipped in the VSIX (relative to ROOT). Tests, scripts and build output are not.
INCLUDE = ['package.json', 'extension.js', 'README.md', 'LICENSE', 'lib', 'media']
SKIP_SUFFIX = ('.vsix', '.pyc', '~', '.bak', '.swp')
# Renames inside the package (vsce does the same so every entry has a content type).
ARCNAME = {'LICENSE': 'LICENSE.txt'}

CONTENT_TYPES = {
    '.json': 'application/json',
    '.js': 'application/javascript',
    '.css': 'text/css',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.md': 'text/markdown',
    '.txt': 'text/plain',
    '.vsixmanifest': 'text/xml',
    '': 'application/octet-stream',
}


def collect():
    files = []
    for item in INCLUDE:
        p = os.path.join(ROOT, item)
        if os.path.isfile(p):
            files.append(item)
        elif os.path.isdir(p):
            for d, _, names in os.walk(p):
                for n in sorted(names):
                    if n.startswith('.') or n.endswith(SKIP_SUFFIX):
                        continue
                    files.append(os.path.relpath(os.path.join(d, n), ROOT))
    return sorted(set(f.replace(os.sep, '/') for f in files))


def manifest(pkg):
    ident = f'{pkg["publisher"]}.{pkg["name"]}'
    kind = ','.join(pkg.get('extensionKind', ['workspace']))
    tags = ','.join(pkg.get('keywords', []))
    cats = ','.join(pkg.get('categories', []))
    has_readme = os.path.isfile(os.path.join(ROOT, 'README.md'))
    has_license = os.path.isfile(os.path.join(ROOT, 'LICENSE'))
    assets = ['<Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />']
    if has_readme:
        assets.append('<Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />')
    if has_license:
        assets.append('<Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE.txt" Addressable="true" />')
    return f'''<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id={quoteattr(pkg["name"])} Version={quoteattr(pkg["version"])} Publisher={quoteattr(pkg["publisher"])} />
    <DisplayName>{escape(pkg.get("displayName", pkg["name"]))}</DisplayName>
    <Description xml:space="preserve">{escape(pkg.get("description", ""))}</Description>
    <Tags>{escape(tags)}</Tags>
    <Categories>{escape(cats)}</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value={quoteattr(pkg["engines"]["vscode"])} />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value={quoteattr(kind)} />
      <Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value="" />
      <Property Id="Microsoft.VisualStudio.Services.GitHubFlavoredMarkdown" Value="true" />
      <Property Id="Microsoft.VisualStudio.Services.Content.Pricing" Value="Free" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    {chr(10).join("    " + a for a in assets).strip()}
  </Assets>
</PackageManifest>
''', ident


def content_types(files):
    exts = sorted({os.path.splitext(ARCNAME.get(f, f))[1].lower() for f in files} | {'.vsixmanifest'})
    lines = ['<?xml version="1.0" encoding="utf-8"?>',
             '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">']
    for e in exts:
        if not e:
            continue
        ct = CONTENT_TYPES.get(e, CONTENT_TYPES[''])
        lines.append(f'  <Default Extension="{e}" ContentType="{ct}" />')
    lines.append('</Types>')
    return '\n'.join(lines) + '\n'


def main():
    with open(os.path.join(ROOT, 'package.json'), encoding='utf-8') as f:
        pkg = json.load(f)
    for k in ('name', 'publisher', 'version', 'engines', 'main'):
        if k not in pkg:
            sys.exit(f'package.json is missing "{k}"')
    files = collect()
    if pkg['main'].lstrip('./') not in files:
        sys.exit(f'main file {pkg["main"]} is not included')
    xml, ident = manifest(pkg)
    out = os.path.join(ROOT, f'{pkg["name"]}-{pkg["version"]}.vsix')
    tmp = out + '.tmp'
    with zipfile.ZipFile(tmp, 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('[Content_Types].xml', content_types(files))
        z.writestr('extension.vsixmanifest', xml)
        for f in files:
            z.write(os.path.join(ROOT, f), 'extension/' + ARCNAME.get(f, f))
    os.replace(tmp, out)
    print(f'built {os.path.basename(out)} ({ident} v{pkg["version"]}, {len(files)} files, {os.path.getsize(out)} bytes)')
    for f in files:
        print('  extension/' + ARCNAME.get(f, f))


if __name__ == '__main__':
    main()
