from datetime import datetime, timezone
import gzip
from hashlib import sha256
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from scripts import build_music_lexicon as lexicon


class LexiconTests(unittest.TestCase):
    def test_artist_quality_filters_and_normalization(self):
        for value in ('周', '42', '２３４', 'ab', '《歌手》', 'Jay [live]', '“Aimer”',
                      '华语群星', '無損', '電影', '吉他', 'The ' * 10, 'cover', 'L I V E',
                      'ＳＥＡ', 'audio', '4k', 'ß', '★', 'hidden\u200bname'):
            with self.subTest(value=value):
                self.assertEqual(lexicon.artist_name(value), '')
        for value in ('IU', 'GD', 'CL', 'S.H.E', 'SHE', 'EXO', 'BTS', 'Eve', 'Ado', 'M2M',
                      'Sia', 'K/DA', 'U2', 'AC/DC', 'A-Lin', 'G.E.M.', '司南', 'YOASOBI'):
            with self.subTest(value=value):
                self.assertEqual(lexicon.artist_name(value), value)
        self.assertEqual(lexicon.artist_name('  ＪＪ   Lin  '), 'JJ Lin')
        self.assertEqual(lexicon.song_key('  Ｆｌｏｗｅｒｓ (Live) [Remastered]'), 'flowers')
        self.assertEqual(lexicon.song_key('水星记 — Live'), '水星记')
        self.assertEqual(lexicon.song_key('One More'), 'onemore')
        self.assertEqual(lexicon.song_key('One (More)'), 'onemore')
        self.assertEqual(lexicon.song_key('晴天'), '')

    def test_aliases_collisions_and_chart_merging(self):
        baseline = {
            'artists': ['陈奕迅', 'Classic Artist', 'Old Band'],
            'aliases': {'classicname': 'Classic Artist', 'holdover': 'Old Band'},
            'hotSongs': {'vanishedhit': 'Classic Artist', 'ambiguoushit': 'Classic Artist',
                         'newversion': 'Classic Artist'},
        }
        pages = [[('Eason Chan', ()), ('New Artist', ('Fresh Name', 'Shared Name')),
                  ('Another Artist', ('Shared Name', 'Holdover'))]]
        charts = [[('City Skyline', [('New Artist', ())]),
                   ('City Skyline (Remix)', [('Fresh Name', ())]),
                   ('New Version (Live)', [('Eason Chan', ())]),
                   ('Duet Track', [('New Artist', ()), ('Classic Artist', ())]),
                   ('Ambiguous Hit', [('Another Artist', ())]),
                   ('Too Generic', [('群星', ())])],
                  [('Ambiguous Hit (Live)', [('Classic Artist', ())]),
                   ('Chart Breakout', [('Breakout Voice', ())])]]
        payload, order = lexicon.build_lexicon(pages, charts, baseline)
        lexicon.validate_payload(payload)
        self.assertIn('Classic Artist', payload['artists'])
        self.assertIn('Breakout Voice', payload['artists'])
        self.assertNotIn('Eason Chan', payload['artists'])
        self.assertEqual(payload['aliases']['easonchan'], '陈奕迅')
        self.assertEqual(payload['aliases']['jaychou'], '周杰伦')
        self.assertEqual(payload['aliases']['freshname'], 'New Artist')
        self.assertEqual(payload['aliases']['classicname'], 'Classic Artist')
        self.assertNotIn('sharedname', payload['aliases'])
        self.assertNotIn('holdover', payload['aliases'])
        self.assertEqual(payload['hotSongs'], {
            'chartbreakout': 'Breakout Voice', 'cityskyline': 'New Artist',
            'newversion': '陈奕迅', 'vanishedhit': 'Classic Artist',
        })
        self.assertEqual(order[-1], 'vanishedhit')
        self.assertEqual(lexicon.build_lexicon(pages, charts, baseline)[0], payload)

    def test_fault_tolerance_logs_a_warning_and_continues(self):
        with patch.object(lexicon, 'get_json', side_effect=TimeoutError('offline')):
            with self.assertLogs(level='WARNING') as log:
                self.assertEqual(lexicon.safe_fetch('QQ chart', lexicon.qq_chart, 26), [])
            self.assertIn('QQ chart: offline', log.output[0])

    def test_deterministic_gzip_and_version_monotonicity(self):
        payload, _ = lexicon.build_lexicon([], [], {})
        compressed = lexicon.compressed_payload(payload)
        self.assertEqual(compressed, lexicon.compressed_payload(payload))
        self.assertEqual(compressed[4:8], b'\0' * 4)
        self.assertEqual(lexicon.decode_payload(compressed), payload)
        now = datetime(2026, 12, 9, tzinfo=timezone.utc)
        manifest = lexicon.manifest_for(payload, compressed, None, now)
        self.assertEqual(manifest['version'], '2026.12.09.1')
        self.assertEqual(manifest['sha256'], sha256(compressed).hexdigest())
        self.assertEqual(lexicon.manifest_for(payload, compressed, manifest, now)['version'], '2026.12.09.2')
        manifest['version'] = '2026.12.11.12'
        self.assertEqual(lexicon.manifest_for(payload, compressed, manifest, now)['version'], '2026.12.11.13')

    def test_no_change_keeps_manifest_and_seed_contains_song_artists(self):
        pages = [[(f'Selected Artist {number}', ()) for number in range(2600)]]
        charts = [[('Chart Breakout', [('Breakout Voice', ())])]]
        payload, hot_order = lexicon.build_lexicon(pages, charts, {})
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / 'public'
            seed = Path(directory) / 'seed.json'
            first = lexicon.write_outputs(output, payload, hot_order, seed)
            seed_data = json.loads(seed.read_bytes())
            lexicon.validate_payload(seed_data)
            self.assertEqual(len(seed_data['artists']), 2500)
            self.assertEqual(seed_data['hotSongs']['chartbreakout'], 'Breakout Voice')
            self.assertIn('Breakout Voice', seed_data['artists'])
            self.assertEqual(lexicon.verify(output), first)
            before = (output / 'manifest.json').read_bytes()
            self.assertEqual(lexicon.write_outputs(output, payload, hot_order, None), first)
            self.assertEqual((output / 'manifest.json').read_bytes(), before)
            self.assertEqual(json.loads(seed.read_bytes()), seed_data)

            (output / lexicon.FILE).write_bytes(gzip.compress(b'{}', mtime=0))
            with self.assertRaisesRegex(ValueError, 'SHA-256 mismatch'):
                lexicon.verify(output)

    def test_invalid_schema_and_size_caps(self):
        with self.assertRaisesRegex(ValueError, 'schema'):
            lexicon.decode_payload(gzip.compress(b'{"schemaVersion":2}', mtime=0))
        with patch.object(lexicon, 'MAX_GZIP', 5):
            with self.assertRaisesRegex(ValueError, 'compressed lexicon exceeds'):
                lexicon.decode_payload(gzip.compress(b'{}', mtime=0))
        with patch.object(lexicon, 'MAX_RAW', 4):
            with self.assertRaisesRegex(ValueError, 'decompressed lexicon exceeds'):
                lexicon.decode_payload(gzip.compress(b'12345', mtime=0))

    def test_musicbrainz_streams_ranked_titles_for_known_artists(self):
        payload, _ = lexicon.build_lexicon([], [], {})
        catalog = {'王菲': ['红豆']}
        fixture = Path(__file__).parent / 'fixtures' / 'canonical_musicbrainz_data.csv'
        lexicon.merge_musicbrainz(fixture, payload, catalog)
        self.assertEqual(catalog, {'王菲': ['红豆', '色盲', '新曲,未发行'], '周杰伦': ['跨时代']})

    def test_catalog_layers_share_version_aliases_and_ordered_gzip_ranges(self):
        pages = [[(f'Selected Artist {number}', ()) for number in range(2500)]]
        charts = [[('七里香', [('周杰倫', (), 1)]), ('联名曲', [('周杰伦', ()), ('王菲', ())])]]
        payload, heat = lexicon.build_lexicon(pages, charts, {})
        catalog = lexicon.build_catalog(payload, charts, {'Jay Chou': ['晴天', '七里香']},
                                        {'周杰伦': ['搁浅', '晴天 (Live)']}, {'周杰伦': ['稻香']})
        self.assertEqual(catalog, {'周杰伦': ['七里香', '联名曲', '晴天', '搁浅', '稻香'], '王菲': ['联名曲']})
        catalog['周杰伦'].extend(f'补充曲目 {number}' for number in range(35))
        with tempfile.TemporaryDirectory() as directory:
            public = Path(directory) / 'public'
            server = Path(directory) / 'server'
            seed = Path(directory) / 'seed.json'
            first = lexicon.write_outputs(public, payload, heat, seed, server, catalog)
            info = lexicon.verify_catalog(public, server, first)
            self.assertEqual(info['artistCount'], first['artistSongArtistCount'])
            self.assertEqual(info['songCount'], first['artistSongCount'])
            self.assertEqual(info['aliases']['jaychou'], '周杰伦')
            data = (server / lexicon.CATALOG_DATA).read_bytes()
            offset, length = info['entries']['周杰伦']
            self.assertEqual(data[offset + 4:offset + 8], bytes(4))
            self.assertEqual(json.loads(gzip.decompress(data[offset:offset + length])),
                             {'version': first['version'], 'artist': '周杰伦', 'songs': catalog['周杰伦']})
            self.assertEqual(lexicon.write_outputs(public, payload, heat, seed, server, catalog), first)
            self.assertEqual((server / lexicon.CATALOG_DATA).read_bytes(), data)

            # A long-tail-only change still invalidates both layers' version.
            catalog['周杰伦'].append('红尘客栈')
            second = lexicon.write_outputs(public, payload, heat, seed, server, catalog)
            self.assertGreater(lexicon.version_tuple(second['version']), lexicon.version_tuple(first['version']))
            self.assertEqual(first['sha256'], second['sha256'])
            self.assertEqual(lexicon.verify_catalog(public, server, second)['version'], second['version'])
            (server / lexicon.CATALOG_DATA).write_bytes(data)
            with self.assertRaisesRegex(ValueError, 'SHA-256'):
                lexicon.verify_catalog(public, server, second)

    def test_qq_song_batch_uses_pagination_and_falls_back_for_failed_artist(self):
        def track(name, mid):
            return {'name': name, 'singer': [{'mid': mid}]}

        replies = [
            {'one': {'code': 0, 'data': {'totalNum': 123, 'songList': [
                {'songInfo': track('第一首歌', 'one')}, {'songInfo': track('无关歌曲', 'other')}]},},
             'two': {'code': 429}},
            {'one': {'code': 0, 'data': {'songList': [{'songInfo': track('第二首歌', 'one')}]}}},
            {'two': {'code': 0, 'data': {'songlist': [track('备用歌曲', 'two')]}}},
        ]
        with patch.object(lexicon, 'qq_request', side_effect=replies) as request:
            self.assertEqual(lexicon.qq_songs_batch(['one', 'two']),
                             {'one': ['第一首歌', '第二首歌'], 'two': ['备用歌曲']})
            pages = [call.args[0] for call in request.call_args_list]
            self.assertEqual(pages[1]['one']['param']['begin'], 100)
            self.assertEqual(pages[2]['two']['method'], 'get_singer_detail_info')

    def test_netease_keeps_artist_id_and_alternate_display_spellings(self):
        self.assertEqual(lexicon.netease_artist({'id': 12085562, 'name': '冯沁苑(买辣椒也用券)',
                                                 'alias': ['LaJiao'], 'trans': ''}),
                         ('冯沁苑', ('LaJiao', '', '买辣椒也用券'), 12085562))

    def test_collection_reserves_regional_and_indie_catalogs_after_a_full_general_feed(self):
        qq_heads = {200: 'QQ Mainland', 2: 'QQ Taiwan', 4: 'QQ Japan', 5: 'QQ Western', 3: 'QQ Korea'}
        ne_heads = {7: 'NE Chinese', 8: 'NE Japan', 96: 'NE Western', 16: 'NE Korea'}
        genres = {'另类/独立': 'Indie Artist', '民谣': 'Folk Artist', '说唱': 'Rap Artist',
                  '古风': 'Guofeng Artist', 'ACG': 'ACG Artist'}
        playlist_ids = {genre: 600 + i for i, genre in enumerate(genres)}
        chart_artists = {
            2884035: 'Original Artist', 2821115454: 'Weekly Original Artist',
            7198109674: 'Hard Ground Artist', 5059661515: 'Folk Chart Artist',
            991319590: 'Rap Chart Artist', 5059642708: 'Guofeng Chart Artist', 71385702: 'ACG Chart Artist',
            **{playlist_ids[genre]: name for genre, name in genres.items()},
        }
        previous = ({f'Mainstream Artist {i}': ['Archived Song'] for i in range(1000)}
                    | {name: ['Cached Song'] for name in [*ne_heads.values(), *qq_heads.values()]})
        songs = [f'Catalog Track {number}' for number in range(120)]
        with (
            patch.object(lexicon, 'HEAD_ARTISTS_PER_REGION', 1),
            patch.object(lexicon, 'qq_artists', side_effect=lambda area, page: [
                (qq_heads.get(area, 'QQ Global'), (), str(area))]),
            patch.object(lexicon, 'netease_artists', side_effect=lambda offset: [
                (f'Mainstream Artist {i}', (), 1000 + i) for i in range(offset, offset + 100)]),
            patch.object(lexicon, 'netease_region_artists', side_effect=lambda area, offset: [
                (ne_heads[area], (), area)]),
            patch.object(lexicon, 'netease_category_artists', return_value=[('Signed Artist', (), 5001)]) as signed,
            patch.object(lexicon, 'netease_genre_playlists', side_effect=lambda genre: [playlist_ids[genre]]) as genre_feeds,
            patch.object(lexicon, 'netease_chart_list', return_value={1: False}),
            patch.object(lexicon, 'netease_chart', side_effect=lambda chart_id: [
                ('Chart Single', [(chart_artists[chart_id], (), chart_id)])] if chart_id in chart_artists
                else [('General Chart Song', [])]),
            patch.object(lexicon, 'netease_songs', return_value=songs) as ne_songs,
            patch.object(lexicon, 'netease_hot_songs', return_value=['Tail Song']),
            patch.object(lexicon, 'qq_songs_batch', side_effect=lambda ids: {mid: songs for mid in ids}) as qq_songs,
            patch.object(lexicon, 'qq_chart', return_value=[('QQ Chart Song', [])]),
            patch.object(lexicon, 'apple_chart', return_value=[('Apple Chart Song', [])]),
        ):
            _, _, catalog = lexicon.collect({}, previous, qq_limit=4)
        signed.assert_called_once_with(5001)
        self.assertEqual({call.args[0] for call in genre_feeds.call_args_list}, set(genres))
        self.assertEqual({call.args[0] for call in ne_songs.call_args_list},
                         {12085562, 5001, *ne_heads, *chart_artists})
        qq_songs.assert_called_once_with(['200', '4', '5', '3'])
        for name in [*ne_heads.values(), 'QQ Mainland', 'QQ Japan', 'QQ Western', 'QQ Korea']:
            self.assertEqual(catalog[name], [*songs, 'Cached Song'])
        for name in chart_artists.values():
            self.assertEqual(catalog[name], ['Chart Single', *songs])

    def test_netease_live_feed_queries_and_late_discovery_charts(self):
        artists = [{'id': 42, 'name': 'Regional Artist'}]
        rows = [{'id': i, 'name': 'General'} for i in range(60)]
        rows.extend([{'id': 60, 'name': '独立音乐榜'}, {'id': 61, 'name': '网易云ACG动画榜'},
                     {'id': 62, 'name': '日本Oricon榜'}])
        with patch.object(lexicon, 'get_json', side_effect=[
            {'artists': artists}, {'playlists': [{'id': 600}]}, {'list': rows},
        ]) as fetch:
            self.assertEqual(lexicon.netease_region_artists(7, 80), [('Regional Artist', ('',), 42)])
            self.assertEqual(lexicon.netease_genre_playlists('另类/独立'), [600])
            self.assertEqual(list(lexicon.netease_chart_list().items())[7:10],
                             [(60, True), (61, True), (62, False)])
        region, category, _ = (parse_qs(urlsplit(call.args[0]).query) for call in fetch.call_args_list)
        self.assertEqual(region, {'area': ['7'], 'type': ['-1'], 'initial': ['-1'],
                                  'offset': ['80'], 'limit': ['80']})
        self.assertEqual(category['cat'], ['另类/独立'])

    def test_netease_playlist_fills_missing_tracks_in_chart_order(self):
        artist = {'id': 42, 'name': 'Indie Artist'}
        songs = [{'id': i, 'name': f'Song {i}', 'ar': [artist]} for i in range(1, 4)]
        with patch.object(lexicon, 'get_json', side_effect=[
            {'playlist': {'trackIds': [{'id': i} for i in (1, 2, 3)], 'tracks': [songs[0]]}},
            {'songs': [songs[2], songs[1]]},
        ]) as fetch:
            chart = lexicon.netease_chart(2884035)
        self.assertEqual([title for title, _ in chart], ['Song 1', 'Song 2', 'Song 3'])
        self.assertEqual(chart[-1][1], [('Indie Artist', ('',), 42)])
        query = parse_qs(urlsplit(fetch.call_args_list[1].args[0]).query)
        self.assertEqual(json.loads(query['c'][0]), [{'id': 2}, {'id': 3}])

    def test_deep_netease_songs_filter_credits_deduplicate_and_cap_depth(self):
        def track(title, artist=42):
            return {'name': title, 'artists': [{'id': artist}]}

        with patch.object(lexicon, 'get_json', side_effect=[
            {'songs': [track(f'Song {i}') for i in range(100)], 'more': True},
            {'songs': [track('Unrelated Song', 9), track('Song 1 (Live)'),
                       *(track(f'Song {i}') for i in range(100, 195))], 'more': True},
        ]) as fetch:
            self.assertEqual(lexicon.netease_songs(42), [f'Song {i}' for i in range(150)])
        self.assertEqual([parse_qs(urlsplit(call.args[0]).query)['offset'][0]
                          for call in fetch.call_args_list], ['0', '100'])

    def test_size_budget_keeps_priority_catalog_and_uses_the_same_client_prefix(self):
        payload, heat = lexicon.build_lexicon([[('Regional Artist', ()), ('Tail Artist', ())]], [], {})
        catalog = {'Regional Artist': ['Regional Track'], 'Tail Artist': ['Tail Track']}
        with tempfile.TemporaryDirectory() as directory:
            public = Path(directory) / 'public'
            server = Path(directory) / 'server'
            with patch.object(lexicon, 'MIN_ARTISTS', 1), patch.object(lexicon, 'MAX_CATALOG_DATA', 125):
                manifest = lexicon.write_outputs(public, payload, heat, None, server, catalog)
            index = lexicon.verify_catalog(public, server, manifest)
            self.assertEqual(list(index['entries']), ['regionalartist'])
            self.assertEqual(manifest['artistSongArtistCount'], 1)
            self.assertLessEqual((server / lexicon.CATALOG_DATA).stat().st_size, 125)
