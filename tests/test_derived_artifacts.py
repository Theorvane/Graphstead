"""Pure unit and negative contract tests for derived-artifact gating (#36).

Zero network, provider, database, Docker, or canonical-write calls.
"""
from __future__ import annotations

import ast
from dataclasses import replace
import pathlib
import traceback
import unittest
from uuid import uuid4

from app.knowledge_artifacts import (
    AdoptionGateConfig,
    AdoptionPolicyError,
    AdoptionUnavailableError,
    ArtifactDependency,
    ArtifactStatus,
    ArtifactUnavailableError,
    CanonicalSourceState,
    DerivedArtifactGate,
    DerivedArtifactManifest,
    GENERATOR_VERSION,
    LiveAccessSnapshot,
    MAX_DEPTH,
    MAX_NODES,
    PublicationGateError,
    RULE_VERSION,
    SCHEMA_VERSION,
    SectionProvenance,
    SourceProvenance,
    build_source_provenance,
    exact_utf8_sha256,
)


class DerivedArtifactGatingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.workspace_id = str(uuid4())
        self.other_workspace_id = str(uuid4())
        self.owner_id = str(uuid4())
        self.editor_id = str(uuid4())
        self.viewer_id = str(uuid4())
        self.gate = DerivedArtifactGate()

        self.note_a_id = str(uuid4())
        self.note_b_id = str(uuid4())
        self.note_c_id = str(uuid4())
        self.target_id = str(uuid4())

        # Exact UTF-8 body with BOM, CRLF, and NFD accented character (Cafe\u0301).
        self.body_a = '\ufeff---\r\nkind: synthetic\r\n---\r\n# Cafe\u0301\r\nPublic excerpt alpha.\r\n'
        self.body_b = '# Restricted Secret\nTOP-SECRET-MARKER-9988 hidden body.\n'
        self.body_c = '# Independent\nUnrelated public signal gamma.\n'
        self.target_body = '\ufeff# Canonical Target\r\nUser authored line.\r\n'

        self.sources: dict[str, CanonicalSourceState] = {
            self.note_a_id: CanonicalSourceState(
                workspace_id=self.workspace_id,
                note_id=self.note_a_id,
                revision=1,
                body=self.body_a,
                title='Public Alpha',
                manual_annotations_rev=2,
            ),
            self.note_b_id: CanonicalSourceState(
                workspace_id=self.workspace_id,
                note_id=self.note_b_id,
                revision=1,
                body=self.body_b,
                title='Secret-Title-Do-Not-Leak',
                manual_annotations_rev=1,
            ),
            self.note_c_id: CanonicalSourceState(
                workspace_id=self.workspace_id,
                note_id=self.note_c_id,
                revision=1,
                body=self.body_c,
                title='Independent Gamma',
                manual_annotations_rev=0,
            ),
            self.target_id: CanonicalSourceState(
                workspace_id=self.workspace_id,
                note_id=self.target_id,
                revision=3,
                body=self.target_body,
                title='Canonical Target',
                manual_annotations_rev=4,
            ),
        }

    def owner_access(self, access_version: int = 10, *, readable: frozenset[str] | None = None, revoked: bool = False) -> LiveAccessSnapshot:
        all_ids = frozenset(self.sources.keys()) if readable is None else readable
        return LiveAccessSnapshot(
            workspace_id=self.workspace_id,
            caller_id=self.owner_id,
            role='owner',
            access_version=access_version,
            readable_note_ids=all_ids,
            writable_note_ids=all_ids,
            revoked=revoked,
        )

    def editor_access(self, access_version: int = 10, *, readable: frozenset[str], writable: frozenset[str], revoked: bool = False) -> LiveAccessSnapshot:
        return LiveAccessSnapshot(
            workspace_id=self.workspace_id,
            caller_id=self.editor_id,
            role='editor',
            access_version=access_version,
            readable_note_ids=readable,
            writable_note_ids=writable,
            revoked=revoked,
        )

    def viewer_access(
        self,
        access_version: int = 10,
        *,
        readable: frozenset[str],
        token_id: str | None = None,
        token_allowlist: frozenset[str] | None = None,
        revoked: bool = False,
    ) -> LiveAccessSnapshot:
        return LiveAccessSnapshot(
            workspace_id=self.workspace_id,
            caller_id=self.viewer_id,
            role='viewer',
            access_version=access_version,
            readable_note_ids=readable,
            writable_note_ids=frozenset(),
            token_id=token_id,
            token_allowlist=token_allowlist,
            revoked=revoked,
        )

    def make_manifest(
        self,
        *,
        artifact_id: str | None = None,
        version: int = 1,
        workspace_id: str | None = None,
        kind: str = 'summary',
        generator_version: str = GENERATOR_VERSION,
        rule_version: str = RULE_VERSION,
        schema_version: str = SCHEMA_VERSION,
        source_ids: tuple[str, ...] = (),
        sources: tuple[SourceProvenance, ...] | None = None,
        dependencies: tuple[ArtifactDependency, ...] = (),
        payload_markdown: str = 'Derived excerpt summary for review.',
        payload_sha256: str | None = None,
        untrusted_data: bool = True,
    ) -> DerivedArtifactManifest:
        prov = (
            tuple(build_source_provenance(self.sources[nid]) for nid in source_ids)
            if sources is None
            else sources
        )
        return DerivedArtifactManifest(
            artifact_id=artifact_id or str(uuid4()),
            version=version,
            workspace_id=workspace_id or self.workspace_id,
            kind=kind,
            generator_version=generator_version,
            rule_version=rule_version,
            schema_version=schema_version,
            sources=prov,
            dependencies=dependencies,
            payload_markdown=payload_markdown,
            payload_sha256=exact_utf8_sha256(payload_markdown) if payload_sha256 is None else payload_sha256,
            untrusted_data=untrusted_data,
        )

    def assert_zero_leakage(self, error: Exception, forbidden_markers: tuple[str, ...]) -> None:
        self.assertIsInstance(error, ArtifactUnavailableError)
        self.assertEqual(error.code, 'artifact_unavailable')
        self.assertEqual(error.status_code, 404)
        self.assertEqual(str(error), 'Artifact unavailable')
        self.assertIsNone(error.__cause__)
        self.assertIsNone(error.__context__)
        self.assertTrue(error.__suppress_context__)
        self.assertEqual(error.args, ('Artifact unavailable',))
        rendered = repr(error) + '\n' + ''.join(traceback.format_exception(error))
        for marker in forbidden_markers:
            self.assertNotIn(marker, str(error))
            self.assertNotIn(marker, ' '.join(str(arg) for arg in error.args))
            self.assertNotIn(marker, rendered)

    # --- Architectural purity / boundary checks ---

    def test_module_has_zero_network_db_env_or_framework_imports(self) -> None:
        path = pathlib.Path(__file__).resolve().parent.parent / 'app' / 'knowledge_artifacts.py'
        tree = ast.parse(path.read_text(encoding='utf-8'))
        forbidden = {'os', 'pathlib', 'fastapi', 'store', 'infra', 'psycopg', 'boto3', 'neo4j', 'httpx', 'urllib', 'socket', 'subprocess'}
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                names = [alias.name for alias in node.names]
            elif isinstance(node, ast.ImportFrom):
                names = [node.module or '']
            else:
                continue
            for name in names:
                self.assertFalse(set(name.split('.')) & forbidden, f'Forbidden import in knowledge_artifacts.py: {name}')

    # --- (a) & (b): Valid publication & manifest/staleness/hash/cycle gates ---

    def test_valid_publication_exact_utf8_diamond_dag_and_citations(self) -> None:
        owner = self.owner_access(access_version=10)
        root_manifest = self.make_manifest(source_ids=(self.note_a_id,), payload_markdown='Root excerpt alpha')
        root = self.gate.publish(
            root_manifest,
            expected_version=0,
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
        )
        self.assertEqual(root.status, ArtifactStatus.CURRENT)
        self.assertEqual(root.manifest.generator_version, GENERATOR_VERSION)
        self.assertEqual(root.manifest.rule_version, RULE_VERSION)
        self.assertEqual(root.manifest.schema_version, SCHEMA_VERSION)

        left = self.gate.publish(
            self.make_manifest(
                source_ids=(self.note_c_id,),
                dependencies=(ArtifactDependency(root.manifest.artifact_id, 1),),
                payload_markdown='Left branch alpha gamma',
            ),
            expected_version=0,
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
        )
        right = self.gate.publish(
            self.make_manifest(
                dependencies=(ArtifactDependency(root.manifest.artifact_id, 1),),
                payload_markdown='Right branch alpha',
            ),
            expected_version=0,
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
        )
        diamond = self.gate.publish(
            self.make_manifest(
                kind='wiki',
                dependencies=(
                    ArtifactDependency(left.manifest.artifact_id, 1),
                    ArtifactDependency(right.manifest.artifact_id, 1),
                ),
                payload_markdown='Diamond synthesis alpha gamma',
            ),
            expected_version=0,
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
        )
        self.assertEqual(diamond.transitive_source_ids, frozenset({self.note_a_id, self.note_c_id}))
        view = self.gate.read_artifact(
            diamond.manifest.artifact_id,
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
        )
        self.assertTrue(view.untrusted_data)
        self.assertEqual(view.status, 'current')
        self.assertEqual({s.note_id for s in view.sources}, {self.note_a_id, self.note_c_id})
        self.assertTrue(any(c.startswith(f'wiki:{self.note_a_id}:r1:') for c in view.citations))

    def test_empty_and_unversioned_manifests_rejected(self) -> None:
        owner = self.owner_access(access_version=10)
        bad_cases = [
            ('empty_sources_and_deps', self.make_manifest(source_ids=(), dependencies=())),
            ('empty_generator_version', self.make_manifest(source_ids=(self.note_a_id,), generator_version='')),
            ('whitespace_generator_version', self.make_manifest(source_ids=(self.note_a_id,), generator_version='   ')),
            ('empty_rule_version', self.make_manifest(source_ids=(self.note_a_id,), rule_version='')),
            ('empty_schema_version', self.make_manifest(source_ids=(self.note_a_id,), schema_version='')),
            ('bad_kind', self.make_manifest(source_ids=(self.note_a_id,), kind='executable-agent')),
            ('untrusted_false', self.make_manifest(source_ids=(self.note_a_id,), untrusted_data=False)),
            ('empty_payload', self.make_manifest(source_ids=(self.note_a_id,), payload_markdown='')),
            ('bool_version', self.make_manifest(source_ids=(self.note_a_id,), version=True)),  # type: ignore[arg-type]
            ('empty_sections', self.make_manifest(
                sources=(SourceProvenance(self.note_a_id, 1, exact_utf8_sha256(self.body_a), ()),),
            )),
        ]
        for label, manifest in bad_cases:
            with self.subTest(case=label):
                with self.assertRaises(PublicationGateError) as caught:
                    self.gate.publish(
                        manifest,
                        expected_version=0,
                        live_sources=self.sources,
                        access=owner,
                        expected_access_version=10,
                    )
                self.assertEqual(caught.exception.code, 'invalid_manifest')

    def test_stale_source_revision_and_deleted_source_rejected(self) -> None:
        owner = self.owner_access(access_version=10)
        # Advance note A to revision 2 while manifest claims revision 1.
        stale_prov = build_source_provenance(self.sources[self.note_a_id])
        self.sources[self.note_a_id] = replace(self.sources[self.note_a_id], revision=2)
        with self.assertRaises(PublicationGateError) as caught:
            self.gate.publish(
                self.make_manifest(sources=(stale_prov,)),
                expected_version=0,
                live_sources=self.sources,
                access=owner,
                expected_access_version=10,
            )
        self.assertEqual(caught.exception.code, 'stale_source')

        # Deleted canonical source must also fail closed.
        deleted_note = replace(self.sources[self.note_c_id], deleted=True)
        self.sources[self.note_c_id] = deleted_note
        with self.assertRaises(PublicationGateError) as caught_deleted:
            self.gate.publish(
                self.make_manifest(sources=(build_source_provenance(deleted_note),)),
                expected_version=0,
                live_sources=self.sources,
                access=owner,
                expected_access_version=10,
            )
        self.assertEqual(caught_deleted.exception.code, 'stale_source')

    def test_exact_utf8_body_section_and_payload_hash_mismatches_rejected(self) -> None:
        owner = self.owner_access(access_version=10)
        valid_prov = build_source_provenance(self.sources[self.note_a_id])

        # Normalization differences MUST fail (BOM stripped, CRLF->LF, NFD->NFC).
        for variant_name, altered_body in (
            ('bom_stripped', self.body_a.lstrip('\ufeff')),
            ('crlf_to_lf', self.body_a.replace('\r\n', '\n')),
            ('nfd_to_nfc', self.body_a.replace('e\u0301', 'é')),
        ):
            with self.subTest(variant=variant_name):
                wrong_body_prov = replace(valid_prov, body_sha256=exact_utf8_sha256(altered_body))
                with self.assertRaises(PublicationGateError) as caught:
                    self.gate.publish(
                        self.make_manifest(sources=(wrong_body_prov,)),
                        expected_version=0,
                        live_sources=self.sources,
                        access=owner,
                        expected_access_version=10,
                    )
                self.assertEqual(caught.exception.code, 'hash_mismatch')

        # Section hash mismatch rejected.
        bad_section = replace(valid_prov.sections[0], content_sha256='0' * 64)
        with self.assertRaises(PublicationGateError) as caught_sec:
            self.gate.publish(
                self.make_manifest(sources=(replace(valid_prov, sections=(bad_section,)),)),
                expected_version=0,
                live_sources=self.sources,
                access=owner,
                expected_access_version=10,
            )
        self.assertEqual(caught_sec.exception.code, 'hash_mismatch')

        # Payload hash mismatch rejected.
        with self.assertRaises(PublicationGateError) as caught_payload:
            self.gate.publish(
                self.make_manifest(source_ids=(self.note_a_id,), payload_sha256='f' * 64),
                expected_version=0,
                live_sources=self.sources,
                access=owner,
                expected_access_version=10,
            )
        self.assertEqual(caught_payload.exception.code, 'hash_mismatch')

    def test_self_dependency_direct_cycle_and_multihop_cycle_rejected(self) -> None:
        owner = self.owner_access(access_version=10)

        # Direct self-dependency (A -> A).
        self_id = str(uuid4())
        with self.assertRaises(PublicationGateError) as caught_self:
            self.gate.publish(
                self.make_manifest(
                    artifact_id=self_id,
                    source_ids=(self.note_a_id,),
                    dependencies=(ArtifactDependency(self_id, 1),),
                ),
                expected_version=0,
                live_sources=self.sources,
                access=owner,
                expected_access_version=10,
            )
        self.assertEqual(caught_self.exception.code, 'dependency_cycle')

        # Build chain A -> B -> C, then try to update A v2 to depend on B (2-hop) and C (3-hop).
        art_a = self.gate.publish(
            self.make_manifest(source_ids=(self.note_a_id,)),
            expected_version=0,
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
        )
        art_b = self.gate.publish(
            self.make_manifest(dependencies=(ArtifactDependency(art_a.manifest.artifact_id, 1),)),
            expected_version=0,
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
        )
        art_c = self.gate.publish(
            self.make_manifest(dependencies=(ArtifactDependency(art_b.manifest.artifact_id, 1),)),
            expected_version=0,
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
        )

        # 2-hop cycle: A(v2) -> B(v1) -> A(v1).
        with self.assertRaises(PublicationGateError) as caught_2hop:
            self.gate.publish(
                self.make_manifest(
                    artifact_id=art_a.manifest.artifact_id,
                    version=2,
                    dependencies=(ArtifactDependency(art_b.manifest.artifact_id, 1),),
                ),
                expected_version=1,
                live_sources=self.sources,
                access=owner,
                expected_access_version=10,
            )
        self.assertEqual(caught_2hop.exception.code, 'dependency_cycle')

        # 3-hop cycle: A(v2) -> C(v1) -> B(v1) -> A(v1).
        with self.assertRaises(PublicationGateError) as caught_3hop:
            self.gate.publish(
                self.make_manifest(
                    artifact_id=art_a.manifest.artifact_id,
                    version=2,
                    dependencies=(ArtifactDependency(art_c.manifest.artifact_id, 1),),
                ),
                expected_version=1,
                live_sources=self.sources,
                access=owner,
                expected_access_version=10,
            )
        self.assertEqual(caught_3hop.exception.code, 'dependency_cycle')

        # Existing head A v1 remains intact and readable.
        self.assertEqual(
            self.gate.read_artifact(
                art_a.manifest.artifact_id,
                live_sources=self.sources,
                access=owner,
                expected_access_version=10,
            ).version,
            1,
        )

    def test_dependency_depth_and_node_budgets_enforced(self) -> None:
        owner = self.owner_access(access_version=10)
        current = self.gate.publish(
            self.make_manifest(source_ids=(self.note_a_id,)),
            expected_version=0,
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
        )
        for _ in range(MAX_DEPTH - 1):
            current = self.gate.publish(
                self.make_manifest(dependencies=(ArtifactDependency(current.manifest.artifact_id, 1),)),
                expected_version=0,
                live_sources=self.sources,
                access=owner,
                expected_access_version=10,
            )
        with self.assertRaises(PublicationGateError) as caught_depth:
            self.gate.publish(
                self.make_manifest(dependencies=(ArtifactDependency(current.manifest.artifact_id, 1),)),
                expected_version=0,
                live_sources=self.sources,
                access=owner,
                expected_access_version=10,
            )
        self.assertEqual(caught_depth.exception.code, 'invalid_dependency')

        # Wide fan-in exceeding MAX_NODES (32 total including root -> 31 deps allowed, 32 rejected).
        gate_wide = DerivedArtifactGate()
        leaves = [
            gate_wide.publish(
                self.make_manifest(source_ids=(self.note_a_id,)),
                expected_version=0,
                live_sources=self.sources,
                access=owner,
                expected_access_version=10,
            )
            for _ in range(MAX_NODES)
        ]
        with self.assertRaises(PublicationGateError) as caught_nodes:
            gate_wide.publish(
                self.make_manifest(
                    dependencies=tuple(ArtifactDependency(item.manifest.artifact_id, 1) for item in leaves),
                ),
                expected_version=0,
                live_sources=self.sources,
                access=owner,
                expected_access_version=10,
            )
        self.assertEqual(caught_nodes.exception.code, 'invalid_dependency')

    def test_transitive_invalidation_on_source_and_upstream_dependency_changes(self) -> None:
        owner = self.owner_access(access_version=10)
        art_a = self.gate.publish(
            self.make_manifest(source_ids=(self.note_a_id,), payload_markdown='Alpha summary'),
            expected_version=0,
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
        )
        art_b = self.gate.publish(
            self.make_manifest(
                dependencies=(ArtifactDependency(art_a.manifest.artifact_id, 1),),
                payload_markdown='Middle summary',
            ),
            expected_version=0,
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
        )
        art_c = self.gate.publish(
            self.make_manifest(
                dependencies=(ArtifactDependency(art_b.manifest.artifact_id, 1),),
                payload_markdown='Leaf transitive summary',
            ),
            expected_version=0,
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
        )
        unrelated = self.gate.publish(
            self.make_manifest(source_ids=(self.note_c_id,), payload_markdown='Gamma independent'),
            expected_version=0,
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
        )

        # Updating upstream art_a v1 -> v2 invalidates art_b and art_c transitively, not unrelated.
        art_a_v2 = self.gate.publish(
            self.make_manifest(
                artifact_id=art_a.manifest.artifact_id,
                version=2,
                source_ids=(self.note_a_id,),
                payload_markdown='Alpha summary v2',
            ),
            expected_version=1,
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
        )
        self.assertEqual(art_a_v2.status, ArtifactStatus.CURRENT)
        for dep_id in (art_b.manifest.artifact_id, art_c.manifest.artifact_id):
            rec = self.gate.get_record_for_audit(dep_id)
            assert rec is not None
            self.assertEqual(rec.status, ArtifactStatus.INVALIDATED)
            self.assertEqual(rec.invalidated_reason, 'dependency_updated')
            with self.assertRaises(ArtifactUnavailableError):
                self.gate.read_artifact(dep_id, live_sources=self.sources, access=owner, expected_access_version=10)
        self.assertEqual(
            self.gate.read_artifact(unrelated.manifest.artifact_id, live_sources=self.sources, access=owner, expected_access_version=10).artifact_id,
            unrelated.manifest.artifact_id,
        )

        # Source revision change invalidates art_a_v2 (and any remaining dependents), leaving unrelated current.
        invalidated = self.gate.invalidate_on_source_change(self.note_a_id, workspace_id=self.workspace_id)
        self.assertEqual(set(invalidated), {art_a.manifest.artifact_id, art_b.manifest.artifact_id, art_c.manifest.artifact_id})
        self.assertNotIn(unrelated.manifest.artifact_id, invalidated)

        # Even WITHOUT calling invalidate_on_source_change, editing note_c dynamically fails closed on read!
        self.sources[self.note_c_id] = replace(self.sources[self.note_c_id], revision=2, body='# Independent\nEdited gamma.\n')
        with self.assertRaises(ArtifactUnavailableError):
            self.gate.read_artifact(unrelated.manifest.artifact_id, live_sources=self.sources, access=owner, expected_access_version=10)

    # --- (c): Live intersection-permission exposure gate & zero leakage ---

    def test_live_access_version_mismatch_and_mid_flight_revocation_fail_closed_without_leakage(self) -> None:
        owner = self.owner_access(access_version=10)
        secret_art = self.gate.publish(
            self.make_manifest(
                source_ids=(self.note_b_id,),
                payload_markdown='Derived secret TOP-SECRET-MARKER-9988',
            ),
            expected_version=0,
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
        )
        forbidden = (self.note_b_id, 'Secret-Title-Do-Not-Leak', 'TOP-SECRET-MARKER-9988')

        # Mismatched live access_version fails closed.
        try:
            self.gate.read_artifact(
                secret_art.manifest.artifact_id,
                live_sources=self.sources,
                access=self.owner_access(access_version=11),
                expected_access_version=10,
            )
        except ArtifactUnavailableError as err:
            self.assert_zero_leakage(err, forbidden)
        else:
            self.fail('Expected ArtifactUnavailableError on access_version mismatch')

        # Allow-then-revoke mid-read race via live_policy callback fails closed before return.
        calls = {'count': 0}

        def flapping_policy() -> LiveAccessSnapshot:
            calls['count'] += 1
            if calls['count'] == 1:
                return self.owner_access(access_version=10)
            return self.owner_access(access_version=11, revoked=True)

        try:
            self.gate.read_artifact(
                secret_art.manifest.artifact_id,
                live_sources=self.sources,
                access=owner,
                expected_access_version=10,
                live_policy=flapping_policy,
            )
        except ArtifactUnavailableError as err:
            self.assert_zero_leakage(err, forbidden)
        else:
            self.fail('Expected ArtifactUnavailableError on mid-read revocation')
        self.assertGreaterEqual(calls['count'], 2)

        # Mid-search revocation fails closed so buffered hits are never returned.
        search_calls = {'count': 0}

        def search_revoking_policy() -> LiveAccessSnapshot:
            search_calls['count'] += 1
            if search_calls['count'] <= 3:
                return self.owner_access(access_version=10)
            return self.owner_access(access_version=11, revoked=True)

        with self.assertRaises(ArtifactUnavailableError) as caught_search:
            self.gate.search_artifacts(
                'secret',
                live_sources=self.sources,
                access=owner,
                expected_access_version=10,
                live_policy=search_revoking_policy,
            )
        self.assert_zero_leakage(caught_search.exception, forbidden)

        # Cross-workspace caller cannot read or publish referencing foreign workspace artifact.
        foreign_owner = LiveAccessSnapshot(
            workspace_id=self.other_workspace_id,
            caller_id=self.owner_id,
            role='owner',
            access_version=10,
            readable_note_ids=frozenset({self.note_a_id, self.note_b_id}),
            writable_note_ids=frozenset({self.note_a_id, self.note_b_id}),
        )
        try:
            self.gate.read_artifact(
                secret_art.manifest.artifact_id,
                live_sources=self.sources,
                access=foreign_owner,
                expected_access_version=10,
            )
        except ArtifactUnavailableError as err:
            self.assert_zero_leakage(err, forbidden)
        else:
            self.fail('Expected ArtifactUnavailableError on cross-workspace read')

    def test_viewer_hidden_source_intersection_noninterference_and_token_allowlist(self) -> None:
        owner = self.owner_access(access_version=10)
        public_art = self.gate.publish(
            self.make_manifest(source_ids=(self.note_a_id,), payload_markdown='Public alpha report'),
            expected_version=0,
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
        )
        # Mixed artifact depends on public note A AND restricted note B, then a downstream summary depends on it.
        mixed_base = self.gate.publish(
            self.make_manifest(
                source_ids=(self.note_a_id, self.note_b_id),
                payload_markdown='Mixed alpha and TOP-SECRET-MARKER-9988 report',
            ),
            expected_version=0,
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
        )
        downstream = self.gate.publish(
            self.make_manifest(
                source_ids=(self.note_c_id,),
                dependencies=(ArtifactDependency(mixed_base.manifest.artifact_id, 1),),
                payload_markdown='Transitive summary of public and restricted notes',
            ),
            expected_version=0,
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
        )

        # Viewer can read note A and note C, but NOT restricted note B.
        viewer = self.viewer_access(access_version=10, readable=frozenset({self.note_a_id, self.note_c_id}))
        forbidden = (self.note_b_id, 'Secret-Title-Do-Not-Leak', 'TOP-SECRET-MARKER-9988')

        # Viewer cannot publish.
        with self.assertRaises(PublicationGateError) as viewer_pub:
            self.gate.publish(
                self.make_manifest(source_ids=(self.note_a_id,)),
                expected_version=0,
                live_sources=self.sources,
                access=viewer,
                expected_access_version=10,
            )
        self.assertEqual(viewer_pub.exception.code, 'access_denied')

        # Viewer sees ONLY public_art; downstream and mixed_base fail identically to an unknown UUID.
        results = self.gate.search_artifacts('', live_sources=self.sources, access=viewer, expected_access_version=10)
        self.assertEqual([item.artifact_id for item in results], [public_art.manifest.artifact_id])

        for hidden_id in (mixed_base.manifest.artifact_id, downstream.manifest.artifact_id, str(uuid4())):
            try:
                self.gate.read_artifact(hidden_id, live_sources=self.sources, access=viewer, expected_access_version=10)
            except ArtifactUnavailableError as err:
                self.assert_zero_leakage(err, forbidden)
            else:
                self.fail('Expected hidden/unknown artifact to fail closed')

        # Noninterference: mutating/invalidating hidden note B never alters viewer's public results.
        baseline = self.gate.search_artifacts('report', live_sources=self.sources, access=viewer, expected_access_version=10)
        self.gate.invalidate_on_source_change(self.note_b_id, workspace_id=self.workspace_id, deleted=True)
        after = self.gate.search_artifacts('report', live_sources=self.sources, access=viewer, expected_access_version=10)
        self.assertEqual(after, baseline)

        # MCP token allowlist strictly narrows viewer access.
        narrowed_token = self.viewer_access(
            access_version=10,
            readable=frozenset({self.note_a_id, self.note_c_id}),
            token_id=str(uuid4()),
            token_allowlist=frozenset({self.note_c_id}),
        )
        self.assertEqual(
            self.gate.search_artifacts('', live_sources=self.sources, access=narrowed_token, expected_access_version=10),
            (),
        )
        with self.assertRaises(ArtifactUnavailableError):
            self.gate.read_artifact(
                public_art.manifest.artifact_id,
                live_sources=self.sources,
                access=narrowed_token,
                expected_access_version=10,
            )

    # --- (d): Reviewable adoption-diff contract & default-OFF / 404 guard ---

    def test_adoption_default_off_404_guard_and_enabled_flag_forbidden(self) -> None:
        owner = self.owner_access(access_version=10)
        art = self.gate.publish(
            self.make_manifest(source_ids=(self.note_a_id,), payload_markdown='Derived proposal line.'),
            expected_version=0,
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
        )
        target = self.sources[self.target_id]

        # Default config unconditionally returns 404 Adoption unavailable.
        with self.assertRaises(AdoptionUnavailableError) as default_err:
            self.gate.propose_adoption(
                art.manifest.artifact_id,
                target_note_id=target.note_id,
                expected_target_revision=target.revision,
                expected_target_body_sha256=target.body_sha256(),
                live_sources=self.sources,
                access=owner,
                expected_access_version=10,
            )
        self.assertEqual((default_err.exception.status_code, default_err.exception.detail), (404, 'Adoption unavailable'))

        # Attempting to enable live adoption execution is unconditionally rejected with 404 deferral error.
        with self.assertRaises(AdoptionPolicyError) as enable_err:
            AdoptionGateConfig(enabled=True)
        self.assertEqual(enable_err.exception.code, 'adoption_deferred_404')
        self.assertEqual(enable_err.exception.status_code, 404)

    def test_adoption_preview_contract_separation_automatic_write_rejection_and_preconditions(self) -> None:
        owner = self.owner_access(access_version=10)
        root = self.gate.publish(
            self.make_manifest(source_ids=(self.note_a_id,), payload_markdown='Derived summary bullet.'),
            expected_version=0,
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
        )
        target = self.sources[self.target_id]
        target_snapshot_before = (target.revision, target.body, target.body_sha256(), target.manual_annotations_rev)
        preview_only = AdoptionGateConfig(allow_preview_only=True)

        # Automatic canonical write is strictly rejected.
        with self.assertRaises(AdoptionPolicyError) as auto_err:
            self.gate.propose_adoption(
                root.manifest.artifact_id,
                target_note_id=target.note_id,
                expected_target_revision=target.revision,
                expected_target_body_sha256=target.body_sha256(),
                live_sources=self.sources,
                access=owner,
                expected_access_version=10,
                gate_config=preview_only,
                auto_apply=True,
            )
        self.assertEqual(auto_err.exception.code, 'automatic_write_forbidden')

        # Disabling human confirmation is rejected.
        with self.assertRaises(AdoptionPolicyError) as confirm_err:
            self.gate.propose_adoption(
                root.manifest.artifact_id,
                target_note_id=target.note_id,
                expected_target_revision=target.revision,
                expected_target_body_sha256=target.body_sha256(),
                live_sources=self.sources,
                access=owner,
                expected_access_version=10,
                gate_config=preview_only,
                require_human_confirmation=False,
            )
        self.assertEqual(confirm_err.exception.code, 'human_confirmation_required')

        # Modifying manual annotations through derived adoption is rejected.
        with self.assertRaises(AdoptionPolicyError) as manual_err:
            self.gate.propose_adoption(
                root.manifest.artifact_id,
                target_note_id=target.note_id,
                expected_target_revision=target.revision,
                expected_target_body_sha256=target.body_sha256(),
                live_sources=self.sources,
                access=owner,
                expected_access_version=10,
                gate_config=preview_only,
                modify_manual_annotations=True,
            )
        self.assertEqual(manual_err.exception.code, 'manual_annotations_protected')

        # Viewer without write permission is rejected.
        viewer = self.viewer_access(access_version=10, readable=frozenset({self.note_a_id, self.target_id}))
        with self.assertRaises(AdoptionPolicyError) as viewer_err:
            self.gate.propose_adoption(
                root.manifest.artifact_id,
                target_note_id=target.note_id,
                expected_target_revision=target.revision,
                expected_target_body_sha256=target.body_sha256(),
                live_sources=self.sources,
                access=viewer,
                expected_access_version=10,
                gate_config=preview_only,
            )
        self.assertEqual(viewer_err.exception.code, 'write_denied')

        # Editor who cannot read a hidden transitive source fails closed with zero metadata leakage.
        restricted_art = self.gate.publish(
            self.make_manifest(
                source_ids=(self.note_a_id, self.note_b_id),
                payload_markdown='Hidden TOP-SECRET-MARKER-9988 proposal',
            ),
            expected_version=0,
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
        )
        editor_no_secret = self.editor_access(
            access_version=10,
            readable=frozenset({self.note_a_id, self.target_id}),
            writable=frozenset({self.target_id}),
        )
        try:
            self.gate.propose_adoption(
                restricted_art.manifest.artifact_id,
                target_note_id=target.note_id,
                expected_target_revision=target.revision,
                expected_target_body_sha256=target.body_sha256(),
                live_sources=self.sources,
                access=editor_no_secret,
                expected_access_version=10,
                gate_config=preview_only,
            )
        except ArtifactUnavailableError as err:
            self.assert_zero_leakage(err, (self.note_b_id, 'Secret-Title-Do-Not-Leak', 'TOP-SECRET-MARKER-9988'))
        else:
            self.fail('Expected ArtifactUnavailableError when editor lacks hidden source access')

        # Valid editor preview produces deterministic diff/precondition record and mutates nothing.
        proposal_1 = self.gate.propose_adoption(
            root.manifest.artifact_id,
            target_note_id=target.note_id,
            expected_target_revision=target.revision,
            expected_target_body_sha256=target.body_sha256(),
            live_sources=self.sources,
            access=editor_no_secret,
            expected_access_version=10,
            gate_config=preview_only,
        )
        proposal_2 = self.gate.propose_adoption(
            root.manifest.artifact_id,
            target_note_id=target.note_id,
            expected_target_revision=target.revision,
            expected_target_body_sha256=target.body_sha256(),
            live_sources=self.sources,
            access=editor_no_secret,
            expected_access_version=10,
            gate_config=preview_only,
        )
        self.assertEqual(proposal_1, proposal_2)
        self.assertTrue(proposal_1.manual_annotations_untouched)
        self.assertTrue(proposal_1.requires_human_confirmation)
        self.assertFalse(proposal_1.automatic_write_allowed)
        self.assertTrue(proposal_1.sharing_policy_gate_pending)
        self.assertEqual(proposal_1.execution_status, 'deferred_404')
        self.assertTrue(proposal_1.preserves_bom)
        self.assertEqual(proposal_1.line_ending, 'crlf')
        self.assertEqual(proposal_1.expected_manual_annotations_rev, 4)
        self.assertIn('+Derived summary bullet.', proposal_1.unified_diff)
        self.assertEqual(len(proposal_1.source_preconditions), 1)
        self.assertEqual(proposal_1.source_preconditions[0].note_id, self.note_a_id)
        self.assertEqual(proposal_1.source_preconditions[0].revision, 1)

        # Canonical target state is strictly untouched.
        current_target = self.sources[self.target_id]
        self.assertEqual(
            (current_target.revision, current_target.body, current_target.body_sha256(), current_target.manual_annotations_rev),
            target_snapshot_before,
        )

        # Precondition verification rejects unconfirmed or wrong-digest confirmations.
        with self.assertRaises(AdoptionPolicyError) as unconfirmed:
            self.gate.verify_adoption_preconditions(
                proposal_1,
                live_sources=self.sources,
                access=editor_no_secret,
                expected_access_version=10,
                human_confirmed=False,
                confirmed_proposal_digest=proposal_1.proposal_digest,
                check_only=True,
            )
        self.assertEqual(unconfirmed.exception.code, 'human_confirmation_required')

        with self.assertRaises(AdoptionPolicyError) as bad_digest:
            self.gate.verify_adoption_preconditions(
                proposal_1,
                live_sources=self.sources,
                access=editor_no_secret,
                expected_access_version=10,
                human_confirmed=True,
                confirmed_proposal_digest='0' * 64,
                check_only=True,
            )
        self.assertEqual(bad_digest.exception.code, 'confirmation_digest_mismatch')

        # Even when all preconditions pass, default check_only=False enforces 404 deferral guard.
        with self.assertRaises(AdoptionUnavailableError) as deferred_apply:
            self.gate.verify_adoption_preconditions(
                proposal_1,
                live_sources=self.sources,
                access=editor_no_secret,
                expected_access_version=10,
                human_confirmed=True,
                confirmed_proposal_digest=proposal_1.proposal_digest,
            )
        self.assertEqual(deferred_apply.exception.status_code, 404)

        # check_only=True reports preconditions satisfied while keeping execution_allowed=False (404).
        check_result = self.gate.verify_adoption_preconditions(
            proposal_1,
            live_sources=self.sources,
            access=editor_no_secret,
            expected_access_version=10,
            human_confirmed=True,
            confirmed_proposal_digest=proposal_1.proposal_digest,
            check_only=True,
        )
        self.assertTrue(check_result.preconditions_satisfied)
        self.assertFalse(check_result.execution_allowed)
        self.assertEqual(check_result.guard_status_code, 404)
        self.assertEqual(check_result.guard_reason, 'adoption_deferred_404')

        # Mutating supporting source revision invalidates preconditions -> renewed preview required.
        stale_sources = dict(self.sources)
        stale_sources[self.note_a_id] = replace(self.sources[self.note_a_id], revision=2)
        with self.assertRaises(AdoptionPolicyError) as stale_src:
            self.gate.verify_adoption_preconditions(
                proposal_1,
                live_sources=stale_sources,
                access=editor_no_secret,
                expected_access_version=10,
                human_confirmed=True,
                confirmed_proposal_digest=proposal_1.proposal_digest,
                check_only=True,
            )
        self.assertEqual(stale_src.exception.code, 'precondition_stale')

        # Mutating manual annotations revision also invalidates preconditions -> renewed preview required.
        manual_changed_sources = dict(self.sources)
        manual_changed_sources[self.target_id] = replace(self.sources[self.target_id], manual_annotations_rev=5)
        with self.assertRaises(AdoptionPolicyError) as manual_stale:
            self.gate.verify_adoption_preconditions(
                proposal_1,
                live_sources=manual_changed_sources,
                access=editor_no_secret,
                expected_access_version=10,
                human_confirmed=True,
                confirmed_proposal_digest=proposal_1.proposal_digest,
                check_only=True,
            )
        self.assertEqual(manual_stale.exception.code, 'precondition_stale')

        # replace_body mode preserves UTF-8 BOM without doubling it, and stale target revision is rejected.
        replace_proposal = self.gate.propose_adoption(
            root.manifest.artifact_id,
            target_note_id=target.note_id,
            expected_target_revision=target.revision,
            expected_target_body_sha256=target.body_sha256(),
            mode='replace_body',
            live_sources=self.sources,
            access=editor_no_secret,
            expected_access_version=10,
            gate_config=preview_only,
        )
        self.assertTrue(replace_proposal.preserves_bom)
        self.assertEqual(replace_proposal.execution_status, 'deferred_404')

        with self.assertRaises(AdoptionPolicyError) as stale_target_preview:
            self.gate.propose_adoption(
                root.manifest.artifact_id,
                target_note_id=target.note_id,
                expected_target_revision=target.revision - 1,
                expected_target_body_sha256=target.body_sha256(),
                live_sources=self.sources,
                access=editor_no_secret,
                expected_access_version=10,
                gate_config=preview_only,
            )
        self.assertEqual(stale_target_preview.exception.code, 'precondition_stale')

        # Precondition verification rejects auto_apply=True and mid-flight access_version change/revocation.
        with self.assertRaises(AdoptionPolicyError) as verify_auto:
            self.gate.verify_adoption_preconditions(
                proposal_1,
                live_sources=self.sources,
                access=editor_no_secret,
                expected_access_version=10,
                human_confirmed=True,
                confirmed_proposal_digest=proposal_1.proposal_digest,
                auto_apply=True,
                check_only=True,
            )
        self.assertEqual(verify_auto.exception.code, 'automatic_write_forbidden')

        with self.assertRaises(ArtifactUnavailableError):
            self.gate.verify_adoption_preconditions(
                proposal_1,
                live_sources=self.sources,
                access=replace(editor_no_secret, access_version=11),
                expected_access_version=10,
                human_confirmed=True,
                confirmed_proposal_digest=proposal_1.proposal_digest,
                check_only=True,
            )

    def test_mid_publish_revocation_commits_nothing_and_prevents_source_oracle(self) -> None:
        # Mid-publish live_policy revocation must abort commit cleanly.
        publish_calls = {'count': 0}

        def revoking_publish_policy() -> LiveAccessSnapshot:
            publish_calls['count'] += 1
            if publish_calls['count'] == 1:
                return self.owner_access(access_version=10)
            return self.owner_access(access_version=11, revoked=True)

        aborted_id = str(uuid4())
        with self.assertRaises(PublicationGateError) as aborted:
            self.gate.publish(
                self.make_manifest(artifact_id=aborted_id, source_ids=(self.note_a_id,)),
                expected_version=0,
                live_sources=self.sources,
                access=self.owner_access(access_version=10),
                expected_access_version=10,
                live_policy=revoking_publish_policy,
            )
        self.assertEqual(aborted.exception.code, 'access_denied')
        self.assertIsNone(self.gate.get_record_for_audit(aborted_id))

        # Unauthorized source fails with access_denied before revision/hash oracle check.
        narrowed_owner = self.owner_access(access_version=10, readable=frozenset({self.note_a_id}))
        wrong_rev_secret = SourceProvenance(
            note_id=self.note_b_id,
            revision=999,
            body_sha256='0' * 64,
            sections=(SectionProvenance('restricted-secret', 1, 1, '1' * 64),),
        )
        with self.assertRaises(PublicationGateError) as oracle_err:
            self.gate.publish(
                self.make_manifest(sources=(wrong_rev_secret,)),
                expected_version=0,
                live_sources=self.sources,
                access=narrowed_owner,
                expected_access_version=10,
            )
        self.assertEqual(oracle_err.exception.code, 'access_denied')
        self.assertNotIn(self.note_b_id, str(oracle_err.exception))

    def test_tampered_proposal_diff_and_omitted_revoked_or_stale_source_rejected(self) -> None:
        """P2 regression (#5069831131): recompute digest and enforce authoritative source closure."""
        owner = self.owner_access(access_version=10)
        two_source_art = self.gate.publish(
            self.make_manifest(
                source_ids=(self.note_a_id, self.note_b_id),
                payload_markdown='Two-source derived excerpt.',
            ),
            expected_version=0,
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
        )
        target = self.sources[self.target_id]
        preview_only = AdoptionGateConfig(allow_preview_only=True)
        proposal = self.gate.propose_adoption(
            two_source_art.manifest.artifact_id,
            target_note_id=target.note_id,
            expected_target_revision=target.revision,
            expected_target_body_sha256=target.body_sha256(),
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
            gate_config=preview_only,
        )
        self.assertEqual(len(proposal.source_preconditions), 2)
        original_digest = proposal.proposal_digest

        # Exact reviewer exploit: tamper unified diff/body hash and drop note_b while keeping
        # original_digest, then revoke note_b and advance its revision.
        tampered_diff = proposal.unified_diff + '\n+Injected unreviewed line'
        tampered_proposal = replace(
            proposal,
            unified_diff=tampered_diff,
            proposed_body_sha256=exact_utf8_sha256('tampered body'),
            source_preconditions=tuple(sp for sp in proposal.source_preconditions if sp.note_id == self.note_a_id),
        )
        revoked_access = self.owner_access(
            access_version=10,
            readable=frozenset({self.note_a_id, self.note_c_id, self.target_id}),
        )
        advanced_sources = dict(self.sources)
        advanced_sources[self.note_b_id] = replace(
            self.sources[self.note_b_id],
            revision=2,
            body='# Restricted Secret\nUpdated secret revision 2.\n',
        )

        with self.assertRaises(AdoptionPolicyError) as tampered_err:
            self.gate.verify_adoption_preconditions(
                tampered_proposal,
                live_sources=advanced_sources,
                access=revoked_access,
                expected_access_version=10,
                human_confirmed=True,
                confirmed_proposal_digest=original_digest,
                check_only=True,
            )
        self.assertEqual(tampered_err.exception.code, 'confirmation_digest_mismatch')

        # Even if an attacker recomputes a self-consistent forged digest over the truncated
        # source_preconditions and passes that forged digest as confirmed_proposal_digest,
        # authoritative transitive source closure MUST fail closed on the omitted revoked source.
        from app.knowledge_artifacts import _compute_proposal_digest

        truncated_sp = tuple(sp for sp in proposal.source_preconditions if sp.note_id == self.note_a_id)
        forged_digest = _compute_proposal_digest(
            workspace_id=proposal.workspace_id,
            derived_artifact_id=proposal.derived_artifact_id,
            derived_artifact_version=proposal.derived_artifact_version,
            derived_payload_sha256=proposal.derived_payload_sha256,
            generator_version=proposal.generator_version,
            rule_version=proposal.rule_version,
            schema_version=proposal.schema_version,
            canonical_target_note_id=proposal.canonical_target_note_id,
            expected_target_revision=proposal.expected_target_revision,
            expected_target_body_sha256=proposal.expected_target_body_sha256,
            expected_manual_annotations_rev=proposal.expected_manual_annotations_rev,
            mode=proposal.mode,
            proposed_body_sha256=proposal.proposed_body_sha256,
            diff_sha256=proposal.diff_sha256,
            preserves_bom=proposal.preserves_bom,
            line_ending=proposal.line_ending,
            ends_with_newline=proposal.ends_with_newline,
            required_access_version=proposal.required_access_version,
            manual_annotations_untouched=proposal.manual_annotations_untouched,
            requires_human_confirmation=proposal.requires_human_confirmation,
            automatic_write_allowed=proposal.automatic_write_allowed,
            source_preconditions=truncated_sp,
        )
        forged_truncated = replace(
            proposal,
            source_preconditions=truncated_sp,
            proposal_digest=forged_digest,
        )
        try:
            self.gate.verify_adoption_preconditions(
                forged_truncated,
                live_sources=advanced_sources,
                access=revoked_access,
                expected_access_version=10,
                human_confirmed=True,
                confirmed_proposal_digest=forged_digest,
                check_only=True,
            )
        except ArtifactUnavailableError as err:
            self.assert_zero_leakage(err, (self.note_b_id, 'Secret-Title-Do-Not-Leak', 'TOP-SECRET-MARKER-9988'))
        else:
            self.fail('Expected ArtifactUnavailableError when omitted authoritative source is revoked')

        # If the omitted source is still readable, advancing its revision fails precondition_stale,
        # and even with an unchanged source, the truncated source list fails confirmation_digest_mismatch.
        with self.assertRaises(AdoptionPolicyError) as omitted_stale:
            self.gate.verify_adoption_preconditions(
                forged_truncated,
                live_sources=advanced_sources,
                access=owner,
                expected_access_version=10,
                human_confirmed=True,
                confirmed_proposal_digest=forged_digest,
                check_only=True,
            )
        self.assertEqual(omitted_stale.exception.code, 'precondition_stale')

        with self.assertRaises(AdoptionPolicyError) as omitted_current:
            self.gate.verify_adoption_preconditions(
                forged_truncated,
                live_sources=self.sources,
                access=owner,
                expected_access_version=10,
                human_confirmed=True,
                confirmed_proposal_digest=forged_digest,
                check_only=True,
            )
        self.assertEqual(omitted_current.exception.code, 'confirmation_digest_mismatch')

        # Tampering diff + recomputing both diff_sha256 and forged proposal_digest still fails
        # against the authoritative target body + artifact payload diff recomputation.
        forged_diff_sha = exact_utf8_sha256(tampered_diff)
        forged_body_sha = exact_utf8_sha256('tampered body')
        forged_diff_digest = _compute_proposal_digest(
            workspace_id=proposal.workspace_id,
            derived_artifact_id=proposal.derived_artifact_id,
            derived_artifact_version=proposal.derived_artifact_version,
            derived_payload_sha256=proposal.derived_payload_sha256,
            generator_version=proposal.generator_version,
            rule_version=proposal.rule_version,
            schema_version=proposal.schema_version,
            canonical_target_note_id=proposal.canonical_target_note_id,
            expected_target_revision=proposal.expected_target_revision,
            expected_target_body_sha256=proposal.expected_target_body_sha256,
            expected_manual_annotations_rev=proposal.expected_manual_annotations_rev,
            mode=proposal.mode,
            proposed_body_sha256=forged_body_sha,
            diff_sha256=forged_diff_sha,
            preserves_bom=proposal.preserves_bom,
            line_ending=proposal.line_ending,
            ends_with_newline=proposal.ends_with_newline,
            required_access_version=proposal.required_access_version,
            manual_annotations_untouched=proposal.manual_annotations_untouched,
            requires_human_confirmation=proposal.requires_human_confirmation,
            automatic_write_allowed=proposal.automatic_write_allowed,
            source_preconditions=proposal.source_preconditions,
        )
        forged_diff_proposal = replace(
            proposal,
            unified_diff=tampered_diff,
            diff_sha256=forged_diff_sha,
            proposed_body_sha256=forged_body_sha,
            proposal_digest=forged_diff_digest,
        )
        with self.assertRaises(AdoptionPolicyError) as forged_diff_err:
            self.gate.verify_adoption_preconditions(
                forged_diff_proposal,
                live_sources=self.sources,
                access=owner,
                expected_access_version=10,
                human_confirmed=True,
                confirmed_proposal_digest=forged_diff_digest,
                check_only=True,
            )
        self.assertEqual(forged_diff_err.exception.code, 'confirmation_digest_mismatch')

    def test_live_policy_and_exposure_provider_exceptions_sanitized_without_swallowing_base_exceptions(self) -> None:
        """P2 regression (#5069831135): sanitize provider RuntimeError on first/final calls; preserve BaseException."""
        owner = self.owner_access(access_version=10)
        art = self.gate.publish(
            self.make_manifest(
                source_ids=(self.note_a_id, self.note_b_id),
                payload_markdown='Mixed secret summary.',
            ),
            expected_version=0,
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
        )
        target = self.sources[self.target_id]
        preview_only = AdoptionGateConfig(allow_preview_only=True)
        proposal = self.gate.propose_adoption(
            art.manifest.artifact_id,
            target_note_id=target.note_id,
            expected_target_revision=target.revision,
            expected_target_body_sha256=target.body_sha256(),
            live_sources=self.sources,
            access=owner,
            expected_access_version=10,
            gate_config=preview_only,
        )

        secret_msg = f'Secret-Title-Do-Not-Leak {self.note_b_id} TOP-SECRET-MARKER-9988'
        forbidden = (self.note_b_id, 'Secret-Title-Do-Not-Leak', 'TOP-SECRET-MARKER-9988')
        viewer = self.viewer_access(access_version=10, readable=frozenset({self.note_a_id}))

        def fail_on_call(fail_at: int, snapshot: LiveAccessSnapshot) -> object:
            state = {'count': 0}

            def provider() -> LiveAccessSnapshot:
                state['count'] += 1
                if state['count'] == fail_at:
                    raise RuntimeError(secret_msg)
                return snapshot

            return provider

        # 1. read_artifact: first-call (entry barrier) and final-call (exit barrier) failures.
        for fail_at, caller in ((1, viewer), (1, owner), (2, owner)):
            with self.subTest(op='read_artifact', fail_at=fail_at, role=caller.role):
                try:
                    self.gate.read_artifact(
                        art.manifest.artifact_id,
                        live_sources=self.sources,
                        access=caller,
                        expected_access_version=10,
                        live_policy=fail_on_call(fail_at, caller),  # type: ignore[arg-type]
                    )
                except ArtifactUnavailableError as err:
                    self.assert_zero_leakage(err, forbidden)
                else:
                    self.fail('Expected detached ArtifactUnavailableError from read_artifact')

        # 2. search_artifacts: entry, mid-loop, and final-call provider failures.
        for fail_at in (1, 2, 4):
            with self.subTest(op='search_artifacts', fail_at=fail_at):
                try:
                    self.gate.search_artifacts(
                        'summary',
                        live_sources=self.sources,
                        access=owner,
                        expected_access_version=10,
                        live_policy=fail_on_call(fail_at, owner),  # type: ignore[arg-type]
                    )
                except ArtifactUnavailableError as err:
                    self.assert_zero_leakage(err, forbidden)
                else:
                    self.fail('Expected detached ArtifactUnavailableError from search_artifacts')

        # 3. propose_adoption: entry and final-call provider failures.
        for fail_at in (1, 3):
            with self.subTest(op='propose_adoption', fail_at=fail_at):
                try:
                    self.gate.propose_adoption(
                        art.manifest.artifact_id,
                        target_note_id=target.note_id,
                        expected_target_revision=target.revision,
                        expected_target_body_sha256=target.body_sha256(),
                        live_sources=self.sources,
                        access=owner,
                        expected_access_version=10,
                        live_policy=fail_on_call(fail_at, owner),  # type: ignore[arg-type]
                        gate_config=preview_only,
                    )
                except ArtifactUnavailableError as err:
                    self.assert_zero_leakage(err, forbidden)
                else:
                    self.fail('Expected detached ArtifactUnavailableError from propose_adoption')

        # 4. verify_adoption_preconditions: entry and final-call provider failures.
        for fail_at in (1, 2):
            with self.subTest(op='verify_adoption_preconditions', fail_at=fail_at):
                try:
                    self.gate.verify_adoption_preconditions(
                        proposal,
                        live_sources=self.sources,
                        access=owner,
                        expected_access_version=10,
                        human_confirmed=True,
                        confirmed_proposal_digest=proposal.proposal_digest,
                        live_policy=fail_on_call(fail_at, owner),  # type: ignore[arg-type]
                        check_only=True,
                    )
                except ArtifactUnavailableError as err:
                    self.assert_zero_leakage(err, forbidden)
                else:
                    self.fail('Expected detached ArtifactUnavailableError from verify_adoption_preconditions')

        # 5. publish: entry and final-call provider failures sanitize message and commit nothing.
        for fail_at in (1, 2):
            with self.subTest(op='publish', fail_at=fail_at):
                pending_id = str(uuid4())
                try:
                    self.gate.publish(
                        self.make_manifest(artifact_id=pending_id, source_ids=(self.note_a_id,)),
                        expected_version=0,
                        live_sources=self.sources,
                        access=owner,
                        expected_access_version=10,
                        live_policy=fail_on_call(fail_at, owner),  # type: ignore[arg-type]
                    )
                except PublicationGateError as err:
                    self.assertEqual(err.code, 'access_denied')
                    self.assertIsNone(err.__cause__)
                    self.assertIsNone(err.__context__)
                    self.assertTrue(err.__suppress_context__)
                    rendered = repr(err) + '\n' + ''.join(traceback.format_exception(err))
                    for marker in forbidden:
                        self.assertNotIn(marker, str(err))
                        self.assertNotIn(marker, rendered)
                    self.assertIsNone(self.gate.get_record_for_audit(pending_id))
                else:
                    self.fail('Expected detached PublicationGateError from publish')

        # 6. Exposure-time live_sources mapping failure also sanitizes cleanly to detached 404.
        class ExplodingSources(dict):
            def get(self, key: object, default: object = None) -> object:
                raise RuntimeError(secret_msg)

        try:
            self.gate.read_artifact(
                art.manifest.artifact_id,
                live_sources=ExplodingSources(),
                access=owner,
                expected_access_version=10,
            )
        except ArtifactUnavailableError as err:
            self.assert_zero_leakage(err, forbidden)
        else:
            self.fail('Expected detached ArtifactUnavailableError on live_sources lookup failure')

        # 7. Process-control BaseException (KeyboardInterrupt) MUST NOT be converted or swallowed.
        def interrupting_policy() -> LiveAccessSnapshot:
            raise KeyboardInterrupt()

        with self.assertRaises(KeyboardInterrupt):
            self.gate.read_artifact(
                art.manifest.artifact_id,
                live_sources=self.sources,
                access=owner,
                expected_access_version=10,
                live_policy=interrupting_policy,
            )


if __name__ == '__main__':
    unittest.main()
