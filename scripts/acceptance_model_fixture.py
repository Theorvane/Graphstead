"""Copy only the approved public model into a new private acceptance fixture."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import tempfile

REVISION = 'faf4aa4225822f3bc6376869cb1164e8e3feedd0'
FILES = {
    'model_optimized.onnx': (235052644, '634d0f66c29dc934c8fa72b8a4fe91dd4d420a22f1d82a241058d4316e659a99'),
    'tokenizer.json': (17083009, 'fa685fc160bbdbab64058d4fc91b60e62d207e8dc60b9af5c002c5ab946ded00'),
    'tokenizer_config.json': (1416, '0666eebf692422757e1dddf3c9fb1ded73ba3dc726c5828671fc89e45bf3609f'),
    'special_tokens_map.json': (964, '8c785abebea9ae3257b61681b4e6fd8365ceafde980c21970d001e834cf10835'),
    'config.json': (673, 'c8ec081fdad2df991bf5abbf18418fec7a5cdaa421f60ffb060a30040b8c376f'),
}


class InvalidModelFixture(ValueError):
    def __init__(self): super().__init__('Invalid approved model fixture')


def stage_fixture(source, directory):
    """No containers/downloads; validated private task input, private verified copy.

    The generated copy is under test-results, already excluded from Docker build
    contexts. Only this copy, never the input host directory, is bind-mounted.
    """
    source = Path(source); root = source.parent
    allowed = {Path('/tmp'), Path(tempfile.gettempdir())}
    allowed |= {path.resolve() for path in allowed}
    destination = Path(directory)/'test-results'/'model-fixture'
    created = False
    try:
        if not source.is_absolute() or '..' in source.parts or root.parent not in allowed:
            raise InvalidModelFixture()
        if source.name != 'multilingual-snapshot' or not re.fullmatch(r'graphstead-a1-model--[A-Za-z0-9_-]+', root.name):
            raise InvalidModelFixture()
        for path in (root, source):
            info = path.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid(): raise InvalidModelFixture()
        if stat.S_IMODE(root.stat().st_mode) & 0o077: raise InvalidModelFixture()
        if {path.name for path in source.iterdir()} != set(FILES): raise InvalidModelFixture()
        destination.parent.mkdir(mode=0o700, exist_ok=True)
        destination.mkdir(mode=0o755); created = True
        for name, (size, expected) in FILES.items():
            descriptor = os.open(source/name, os.O_RDONLY | os.O_NOFOLLOW)
            with os.fdopen(descriptor, 'rb') as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.geteuid() or info.st_size != size:
                    raise InvalidModelFixture()
                count = 0; digest = hashlib.sha256(); target = destination/name
                with target.open('xb') as output:
                    while block := stream.read(1024*1024):
                        count += len(block)
                        if count > size: raise InvalidModelFixture()
                        digest.update(block); output.write(block)
                if count != size or digest.hexdigest() != expected: raise InvalidModelFixture()
                target.chmod(0o444)
        return destination
    except (OSError, ValueError):
        if created: shutil.rmtree(destination)
        raise InvalidModelFixture() from None


def mount_fixture(compose_text, fixture):
    marker = '    volumes: ["models:/models"]'
    if compose_text.count(marker) != 2: raise InvalidModelFixture()
    binding = ('    volumes:\n      - type: bind\n        source: ' + json.dumps(str(Path(fixture).resolve())) +
        '\n        target: /models\n        read_only: true\n        bind:\n          create_host_path: false')
    return compose_text.replace(marker, binding)
