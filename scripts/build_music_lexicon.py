#!/usr/bin/env python3
"""Build the schema-v1 client lexicon and the versioned per-artist catalog."""

import argparse
import csv
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import gzip
from hashlib import sha256
from html import unescape
from http.client import HTTPException
from io import BytesIO
from itertools import chain, islice, zip_longest
import json
import logging
from pathlib import Path
import re
import tempfile
from threading import Lock
from time import monotonic, sleep
import zlib
import unicodedata
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / 'website/public/music-lexicon'
CATALOG = ROOT / 'website/data/music-lexicon'
SEED = ROOT / 'src/domain/musicLexiconSeed.json'
FILE = 'lexicon-v1.json.gz'
SCHEMA = 1
MIN_ARTISTS = 1000
MAX_HOT_SONGS = 12000
MAX_MANIFEST = 16 * 1024
MAX_GZIP = 4 * 1024 * 1024
MAX_RAW = 16 * 1024 * 1024
MAX_CLIENT_GZIP = 550 * 1024
MAX_SEED = 120 * 1024
MAX_ARTIST_SONGS = 150
MAX_ARTIST_BYTES = 128 * 1024
MAX_CATALOG_DATA = 5 * 1024 * 1024
CLIENT_ARTISTS = 1200
QQ_BATCH_SIZE = 8
HEAD_ARTISTS_PER_REGION = 120
NETEASE_DISCOVERY_ARTISTS = 160
CATALOG_INDEX = 'artist-songs.idx.json'
CATALOG_DATA = 'artist-songs.dat'
TRADITIONAL, SIMPLIFIED = json.loads((ROOT / 'website/music-lexicon-characters.json').read_bytes())
CATALOG_TRANSLATION = str.maketrans(TRADITIONAL, SIMPLIFIED)
PACING = {'music.163.com': .020, 'u.y.qq.com': .045}
REQUEST_LOCK = Lock()
NEXT_REQUEST = {}
QQ_AREAS = {-100: 40, 200: 25, 2: 20, 4: 20, 5: 20, 3: 15}
# Chinese (mainland and HK/TW), Japanese, Western, Korean.
QQ_HEAD_AREAS = ((200, 2), (4,), (5,), (3,))
QQ_TOP_IDS = (26, 27, 62, 4, 28, 5, 59, 61, 3, 16, 17, 72, 60, 67)
APPLE_STOREFRONTS = ('cn', 'tw', 'hk', 'jp', 'kr', 'us')
NETEASE = 'https://music.163.com'
NETEASE_HEAD_AREAS = (7, 8, 96, 16)
NETEASE_CATEGORIES = tuple(region + kind for region in (1000, 2000, 6000, 7000, 4000)
                           for kind in (1, 2, 3))
NETEASE_SIGNED_ARTISTS = 5001
NETEASE_DISCOVERY_GENRES = ('另类/独立', '民谣', '说唱', '古风', 'ACG')
NETEASE_DISCOVERY_CHARTS = (
    2884035, 2821115454, 7198109674,  # Original Chart, Weekly Original Discovery, Hard Ground
    5059661515, 991319590, 5059642708, 71385702,  # Folk, Chinese Rap, Guofeng, ACG
)
NETEASE_DISCOVERY_LABELS = re.compile(r'原创|独立|Indie|星云|民谣|说唱|国风|古风|ACG', re.IGNORECASE)

CURATED = {
    '王菲': ('Faye Wong', '王靖雯'),
    '周杰伦': ('周杰倫', 'Jay Chou'),
    '陈奕迅': ('陳奕迅', 'Eason Chan'),
    '林俊杰': ('林俊傑', 'JJ Lin'),
    '邓紫棋': ('鄧紫棋', 'G.E.M.', 'GEM', 'G.E.M.邓紫棋', 'G.E.M.鄧紫棋'),
    '周华健': ('周華健', 'Emil Chau', 'Wakin Chau'),
    '张学友': ('張學友', 'Jacky Cheung'),
    '刘德华': ('劉德華', 'Andy Lau'),
    '张国荣': ('張國榮', 'Leslie Cheung'),
    '梅艳芳': ('梅艷芳', 'Anita Mui'),
    '张惠妹': ('張惠妹', 'A-Mei', 'Amit', '阿密特'),
    '蔡依林': ('Jolin Tsai',),
    '孙燕姿': ('孫燕姿', 'Stefanie Sun'),
    '梁静茹': ('梁靜茹', 'Fish Leong'),
    '陶喆': ('陶吉吉', 'David Tao'),
    '许嵩': ('許嵩', 'Vae'),
    '王力宏': ('Leehom Wang', 'Wang Leehom'),
    '罗大佑': ('羅大佑', 'Lo Ta-yu'),
    '李宗盛': ('Jonathan Lee',),
    '邓丽君': ('鄧麗君', 'Teresa Teng'),
    '林忆莲': ('林憶蓮', 'Sandy Lam'),
    '陈慧娴': ('陳慧嫻', 'Priscilla Chan'),
    '吴雨霏': ('吳雨霏', 'Kary Ng'),
    '杨千嬅': ('楊千嬅', 'Miriam Yeung'),
    '郑秀文': ('鄭秀文', 'Sammi Cheng'),
    '谢安琪': ('謝安琪', 'Kay Tse'),
    '容祖儿': ('容祖兒', 'Joey Yung'),
    '林宥嘉': ('Yoga Lin',),
    '黄霄雲': ('黃霄雲', '黄霄云'),
    '周深': ('Charlie Zhou', 'Zhou Shen'),
    '毛不易': ('Mao Buyi',),
    '陈粒': ('陳粒',),
    '房东的猫': ('房東的貓',),
    '五月天': ('Mayday',),
    '苏打绿': ('蘇打綠', 'Sodagreen', '鱼丁糸', '魚丁糸'),
    '草东没有派对': ('草東沒有派對', 'No Party For Cao Dong'),
    '逃跑计划': ('逃跑計劃', 'Escape Plan'),
    '紫雨林': ('Jaurim', '자우림'),
    'IU': ('李知恩', '아이유'),
    'GD': ('G-Dragon', '权志龙', '權志龍', '지드래곤'),
    'BTS': ('防弹少年团', '防彈少年團', '방탄소년단'),
    'EXO': ('엑소',),
    'S.H.E': ('SHE',),
    'A-Lin': ('黄丽玲', '黃麗玲'),
    'YOASOBI': ('ヨアソビ',),
    'Ado': ('アド',),
    'LiSA': ('织部里沙', '織部里沙'),
    'Aimer': ('エメ',),
    'Eve': ('イブ',),
    'ANZA': ('大山アンザ', '大山安座'),
    '宇多田ヒカル': ('宇多田光', 'Hikaru Utada'),
    '米津玄師': ('米津玄师', 'Kenshi Yonezu', 'ハチ'),
    '椎名林檎': ('Sheena Ringo',),
    '久石譲': ('久石让', '久石讓', 'Joe Hisaishi'),
    '坂本龍一': ('坂本龙一', 'Ryuichi Sakamoto'),
    '澤野弘之': ('泽野弘之', 'Hiroyuki Sawano'),
    '中島美嘉': ('中岛美嘉', 'Mika Nakashima'),
    '初音ミク': ('初音未来', 'Hatsune Miku'),
    '花譜': ('花谱', 'KAF'),
    'ReoNa': (), 'ClariS': (), 'ZARD': (), 'RADWIMPS': (),
    'Venoflame': (), '司南': (), '洛天依': (), '陈致逸': ('陳致逸', 'Yu-Peng Chen'),
    '买辣椒也用券': ('冯沁苑', 'LaJiao'),
    'Taylor Swift': ('泰勒·斯威夫特', '泰勒絲'),
    'Michael Jackson': ('迈克尔·杰克逊', '麥可·傑克森'),
    'The Beatles': ('披头士乐队', '披頭四樂團'),
    'Linkin Park': ('林肯公园', '聯合公園'),
    'M2M': (), 'Sia': (), 'K/DA': (), 'U2': (), 'AC/DC': (), 'CL': (),
}
NETEASE_CURATED_ARTISTS = [('买辣椒也用券', (), 12085562)]
SHORT_ARTISTS = {'IU', 'GD', 'CL', 'S.H.E', 'SHE', 'EXO', 'BTS', 'Eve', 'Ado',
                 'M2M', 'Sia', 'K/DA', 'U2', 'AC/DC', 'A-Lin', 'G.E.M.'}
STOP_WORDS = """
群星 华语群星 華語群星 众星 眾星 合唱 合唱团 合唱團 未知 未知歌手 不详 不詳 匿名 纯音乐 純音樂
轻音乐 輕音樂 伴奏 原声 原聲 原声带 原聲帶 音乐 音樂 歌手 现场 現場 官方 翻唱 原唱 电台 電台
合集 串烧 串燒 大声 大聲 精灵 精靈 故事 回忆 回憶 青春 世界 时间 時間 未来 未來 梦想 夢想
快乐 快樂 幸福 孤独 孤獨 温柔 溫柔 声音 聲音 录音棚 錄音棚 录音室 錄音室 电影 電影 动画 動畫
动漫 動漫 游戏 遊戲 国语 國語 粤语 粵語 日语 日語 英语 英語 韩语 韓語 完整 高清 无损 無損 字幕
推荐 推薦 分享 钢琴 鋼琴 吉他 提琴 黑胶 黑膠 演奏 乐队 樂隊 乐团 樂團 音效 孤单 孤單 版本 合作
混音 重制 重製 主题曲 主題曲 插曲 片头曲 片頭曲 片尾曲 音质 音質 新歌 老歌 经典 經典 流行
摇滚 搖滾 说唱 說唱 电音 電音 民谣 民謠 国风 國風 古风 古風 纯享 純享 治愈 治癒 放松 放鬆
演唱会 演唱會 音乐节 音樂節 精选 精選 直播 节目 節目 舞台 评论 評論 视频 視頻 音频 音頻 歌曲
翻译 翻譯 歌词 歌詞 小样 小樣 简介 簡介 剪辑 剪輯 预告 預告 主题 主題 测试 測試 背景 月亮 太阳
太陽 白云 白雲 蓝天 藍天 星空 小雨 大海 清风 清風 微风 微風 春天 夏天 秋天 冬天 晚安 你好 谢谢 謝謝
sea sun day man boy girl red blue max top hot new one two air sky ice cat dog fox pop rock rap
love time life home star moon rain wind fire soul mind free real true best live ost mv dj mc op ed
tv ai 4k 8k hd hq cover remix music band audio video sound voice piano dream light night world
water stone magic radio track album final first black white green super ultra various unknown
instrumental soundtrack official acoustic original karaoke lyrics lyric mix edit version artists
artist singer studio production records test theme none null summer winter autumn spring snow
art beat echo flow dark wild hope heart lost zero neon sunshine angel cloud city good cool demo
"""
ARTIST_PUNCTUATION = re.compile(r"""[\[\](){}<>《》〈〉「」『』【】〔〕〖〗“”‘’"'«»]""")
SONG_SUFFIX = re.compile(
    r'\s*(?:\(([^()]*)\)|\[([^\[\]]*)\]|[-–—]\s+([^-–—]+))$')
SONG_VERSION = re.compile(
    r'^(?:live\b.*|remix\b.*|acoustic\b.*|instrumental\b.*|remaster(?:ed)?\b.*|'
    r'(?:album|original|single|radio|studio|demo) (?:version|edit)|'
    r'.+\b(?:remix|version|edit)|(?:现场|現場|演唱会|演唱會|伴奏|纯音乐|純音樂|重制|重製|'
    r'翻唱|原唱|录音室|錄音室)(?:版|版本)?(?:\s*.*)?)$', re.IGNORECASE)


def clean(value):
    return ' '.join(unicodedata.normalize('NFKC', unescape(value)).split()) if isinstance(value, str) else ''


def key(value):
    return ''.join(char for char in clean(value).lower() if char.isalnum())


BLOCKED_KEYS = {key(name) for name in STOP_WORDS.split()} | {
    'variousartists', 'unknownartist', 'originalsoundtrack', 'backgroundmusic', 'bgm'
}
SHORT_KEYS = {key(name) for name in SHORT_ARTISTS}
DIRECTORY_NOISE = {key('原声大碟'), key('原聲大碟')}


def artist_name(value):
    name = clean(value)
    normalized = key(name)
    if (not 0 < len(name) <= 32 or ARTIST_PUNCTUATION.search(name)
            or any(unicodedata.category(char).startswith('C') for char in name)
            or not any(char.isalpha() for char in normalized) or normalized in BLOCKED_KEYS
            or (len(normalized) <= 2 and normalized not in SHORT_KEYS
                and (len(normalized) == 1 or normalized.isascii()))):
        return ''
    return name


def core_song_name(value):
    title = clean(value)
    while match := SONG_SUFFIX.search(title):
        suffix = next(part for part in match.groups() if part is not None)
        if not SONG_VERSION.fullmatch(suffix.strip()):
            break
        title = title[:match.start()]
    return title


def song_key(value):
    normalized = key(core_song_name(value))
    if (3 <= len(normalized) <= 120 and normalized not in BLOCKED_KEYS
            and any(char.isalpha() for char in normalized)):
        return normalized
    return ''


def catalog_key(value):
    return key(value).translate(CATALOG_TRANSLATION)


def catalog_song(value):
    title = core_song_name(value)
    normalized = catalog_key(title)
    if (2 <= len(normalized) <= 120 and len(title) <= 120
            and (len(normalized) > 2 or not normalized.isascii())
            and any(char.isalpha() for char in normalized)):
        return title
    return ''


def get_json(url, referer, timeout=8):
    host = urlsplit(url).hostname
    if interval := PACING.get(host):
        with REQUEST_LOCK:
            now = monotonic()
            start = max(now, NEXT_REQUEST.get(host, now))
            NEXT_REQUEST[host] = start + interval
        sleep(max(0, start - monotonic()))
    request = Request(url, headers={'User-Agent': 'Mozilla/5.0 (compatible; BiliMusic Lexicon/1)',
                                    'Referer': referer, 'Accept': 'application/json'})
    with urlopen(request, timeout=timeout) as response:
        body = response.read(MAX_RAW + 1)
    if len(body) > MAX_RAW:
        raise ValueError('source response exceeds size limit')
    return json.loads(body)


def qq_json(module, method, params):
    response = qq_request({'req': {'module': module, 'method': method, 'param': params}})['req']
    if response['code'] != 0:
        raise ValueError(f"QQ status {response['code']}")
    return response['data']


def qq_request(request):
    url = 'https://u.y.qq.com/cgi-bin/musicu.fcg?' + urlencode({'data': compact_json(request)})
    return get_json(url, 'https://y.qq.com/')


def safe_fetch(label, fetch, *args):
    try:
        rows = fetch(*args)
        if not rows:
            logging.warning('%s returned no entries', label)
        return rows
    except (OSError, HTTPException, EOFError, ValueError, TypeError, KeyError, AttributeError) as error:
        logging.warning('%s: %s', label, error)
        return []


def qq_artists(area, page):
    rows = qq_json('Music.SingerListServer', 'get_singer_list', {
        'area': area, 'sex': -100, 'genre': -100, 'index': -100,
        'sin': (page - 1) * 80, 'cur_page': page,
    })['singerlist']
    artists = []
    for row in rows:
        name = clean(row['singer_name'])
        # QQ appends a translation in parentheses on some regional lists.
        match = re.fullmatch(r'(.+?) \(([^()]+)\)', name)
        if match and any(ord(char) > 127 for char in name):
            base, translated = match.groups()
            if artist_name(base) and artist_name(translated):
                artists.append((base, (translated,), row['singer_mid']))
                continue
        artists.append((name, (), row['singer_mid']))
    return artists


def netease_artist(row):
    name = clean(row['name'])
    aliases = (*row.get('alias', []), row.get('trans', ''))
    match = re.fullmatch(r'(.+?)\s*\(([^()]+)\)', name)
    if match and all(map(artist_name, match.groups())):
        name, alternate = match.groups()
        aliases = (*aliases, alternate)
    return name, aliases, row.get('id')


def netease_hot_songs(artist_id):
    data = get_json(f'{NETEASE}/api/artist/{artist_id}', NETEASE)
    return [row['name'] for row in data['hotSongs']]


def netease_songs(artist_id):
    songs = {}
    for offset in (0, 100):
        query = urlencode({'id': artist_id, 'work': 'true', 'order': 'hot',
                           'offset': offset, 'limit': 100})
        data = safe_fetch(f'NetEase artist {artist_id}, song offset {offset}', get_json,
                          f'{NETEASE}/api/v1/artist/songs?{query}', NETEASE) or {}
        for row in data.get('songs', []):
            if any(credit.get('id') == artist_id for credit in (row.get('ar') or row.get('artists', []))):
                if title := catalog_song(row['name']):
                    songs.setdefault(catalog_key(title), title)
        if not data.get('more'):
            break
    return list(songs.values())[:MAX_ARTIST_SONGS] or netease_hot_songs(artist_id)


def qq_songs_batch(artists):
    def request(singers, module, method, params):
        if not singers:
            return {}
        payload = {mid: {'module': module, 'method': method, 'param': params(mid)}
                   for mid in singers}
        return safe_fetch(f'QQ artist songs ({method}, {len(singers)} artists)', qq_request, payload) or {}

    def rows(data, mid, field):
        result = data.get(mid, {})
        if result.get('code') == 0:
            return result.get('data', {}).get(field, [])
        return []

    def titles(data, mid, field, unwrap):
        songs = [unwrap(row) for row in rows(data, mid, field)]
        return [song['name'] for song in songs
                if any(credit.get('mid') == mid for credit in song.get('singer', []))]

    def song_list(begin, count):
        return lambda mid: {'singerMid': mid, 'begin': begin, 'num': count, 'order': 1}

    module = 'musichall.song_list_server'
    method = 'GetSingerSongList'
    first = request(artists, module, method, song_list(0, 100))
    result = {mid: titles(first, mid, 'songList', lambda row: row['songInfo']) for mid in artists}
    more = [mid for mid in artists if first.get(mid, {}).get('data', {}).get('totalNum', 0) > 100
            and result[mid]]
    # Overfetch so duplicates and edition suffixes need not consume the full allowance.
    second = request(more, module, method, song_list(100, 100))
    for mid in more:
        result[mid].extend(titles(second, mid, 'songList', lambda row: row['songInfo']))
    missing = [mid for mid in artists if not result[mid]]
    fallback = request(missing, 'music.web_singer_info_svr', 'get_singer_detail_info',
                       lambda mid: {'singermid': mid, 'sort': 5, 'sin': 0, 'num': 30})
    for mid in missing:
        result[mid] = titles(fallback, mid, 'songlist', lambda row: row)
    return result


def netease_artists(offset):
    url = f'{NETEASE}/api/artist/top?offset={offset}&limit=100'
    return [netease_artist(row) for row in get_json(url, NETEASE)['artists']]


def netease_category_artists(category):
    url = f'{NETEASE}/api/artist/list?categoryCode={category}&offset=0&limit=70'
    return [netease_artist(row) for row in get_json(url, NETEASE)['artists']]


def netease_region_artists(area, offset):
    query = urlencode({'area': area, 'type': -1, 'initial': -1, 'offset': offset, 'limit': 80})
    return [netease_artist(row) for row in get_json(f'{NETEASE}/api/v1/artist/list?{query}', NETEASE)['artists']]


def netease_genre_playlists(genre):
    query = urlencode({'cat': genre, 'order': 'hot', 'limit': 2, 'offset': 0})
    return [row['id'] for row in get_json(f'{NETEASE}/api/playlist/list?{query}', NETEASE)['playlists']]


def netease_chart_list():
    rows = get_json(f'{NETEASE}/api/toplist', NETEASE)['list']
    # Keep the leading charts and make room for music categories further down the feed.
    primary = rows[:7]
    regional = re.compile(r'日语|欧美|韩语|Oricon|Billboard|粤语|电音|摇滚|抖音')
    ordered = (primary + [row for row in rows[7:] if NETEASE_DISCOVERY_LABELS.search(row['name'])]
               + [row for row in rows[7:] if regional.search(row['name'])] + rows[7:])
    return dict(islice({row['id']: bool(NETEASE_DISCOVERY_LABELS.search(row['name']))
                        for row in ordered}.items(), 45))


def netease_chart(chart_id):
    playlist = get_json(f'{NETEASE}/api/v6/playlist/detail?id={chart_id}', NETEASE)['playlist']
    # Many playlists expose only the first ten full tracks in the detail response.
    songs = {row['id']: row for row in playlist['tracks']}
    track_ids = [row['id'] for row in playlist['trackIds'][:100]]
    missing = [{'id': track_id} for track_id in track_ids if track_id not in songs]
    if missing:
        query = urlencode({'c': compact_json(missing)})
        detail = safe_fetch(f'NetEase playlist {chart_id} tracks', get_json,
                            f'{NETEASE}/api/v3/song/detail?{query}', NETEASE)
        songs.update((row['id'], row) for row in (detail or {}).get('songs', []))
    return [(songs[track_id]['name'], [netease_artist(artist) for artist in songs[track_id]['ar']])
            for track_id in track_ids if track_id in songs]


def qq_chart(chart_id):
    data = qq_json('musicToplist.ToplistInfoServer', 'GetDetail',
                   {'topid': chart_id, 'offset': 0, 'num': 100})
    return [(row['name'], [(artist['name'], (), artist.get('mid')) for artist in row['singer']])
            for row in data['songInfoList']]


def apple_chart(store):
    url = f'https://rss.marketingtools.apple.com/api/v2/{store}/music/most-played/100/songs.json'
    data = get_json(url, 'https://rss.marketingtools.apple.com/', timeout=4)
    # The feed has a display credit instead of separate artist IDs. Leave
    # visible collaborations out of the single-artist title index.
    collaboration = re.compile(r'\s(?:&|x|\+|feat\.?|ft\.?)\s|[、×,]', re.IGNORECASE)
    return [(row['name'], [] if collaboration.search(row['artistName']) else [(row['artistName'], ())])
            for row in data['feed']['results']]


def fetch_all(pool, jobs):
    futures = [pool.submit(safe_fetch, *job) for job in jobs]
    return [future.result() for future in futures]


def interleave(groups):
    return (entry for row in zip_longest(*groups) for entry in row if entry is not None)


def chart_credits(chart):
    return [credit for _, credits in chart for credit in credits]


def artist_directory(credits, names, limit=None, excluded=()):
    seen = set(excluded)
    artists = {}
    for name, _, artist_id in credits:
        if limit is not None and len(artists) >= limit:
            break
        canonical = names.get(catalog_key(name))
        if artist_id and artist_id not in artists and canonical and canonical not in seen:
            artists[artist_id] = canonical
            seen.add(canonical)
    return artists


def regional_artist_directory(regions, names, limit=None):
    selected = []
    seen = set()
    for credits in regions:
        region = artist_directory(credits, names, HEAD_ARTISTS_PER_REGION, seen)
        selected.append(region.items())
        seen.update(region.values())
    return dict(islice(interleave(selected), limit))


def collect(existing, prior_catalog, qq_limit):
    with ThreadPoolExecutor(max_workers=24) as pool, ThreadPoolExecutor(max_workers=12) as qq_pool:
        chart_list = pool.submit(safe_fetch, 'NetEase toplist', netease_chart_list)
        # Interleave regions by page so the popularity-based seed represents each region.
        qq_jobs = [(f'QQ singers {area}, page {page}', qq_artists, area, page)
                   for page in range(1, max(QQ_AREAS.values()) + 1)
                   for area, pages in QQ_AREAS.items() if page <= pages]
        ne_jobs = [(f'NetEase artists offset {offset}', netease_artists, offset)
                   for offset in range(0, 1000, 100)]
        region_jobs = [(f'NetEase artists area {area}, offset {offset}', netease_region_artists, area, offset)
                       for area in NETEASE_HEAD_AREAS for offset in (0, 80)]
        regional_pages = fetch_all(pool, region_jobs)
        ne_regions = [list(chain.from_iterable(regional_pages[start:start + 2]))
                      for start in range(0, len(regional_pages), 2)]
        genre_playlists = fetch_all(pool, [(f'NetEase playlists for {genre}', netease_genre_playlists, genre)
                                           for genre in NETEASE_DISCOVERY_GENRES])
        ne_chart_ids = (dict.fromkeys(NETEASE_DISCOVERY_CHARTS, True) | (chart_list.result() or {})
                        | dict.fromkeys(interleave(genre_playlists), True))
        # The fixed feeds have priority and still run if the toplist catalog is unavailable.
        ne_chart_ids.update(dict.fromkeys(NETEASE_DISCOVERY_CHARTS, True))
        artist_pages = fetch_all(pool, ne_jobs + qq_jobs)
        chart_jobs = [
            *((f'NetEase playlist {chart_id}', netease_chart, chart_id) for chart_id in ne_chart_ids),
            *((f'QQ chart {chart_id}', qq_chart, chart_id) for chart_id in QQ_TOP_IDS),
            *((f'Apple Music {store}', apple_chart, store) for store in APPLE_STOREFRONTS),
        ]
        charts = fetch_all(pool, chart_jobs)
        netease_pages = artist_pages[:len(ne_jobs)]
        signed_artists = safe_fetch('NetEase signed artists', netease_category_artists, NETEASE_SIGNED_ARTISTS)
        if sum(map(len, netease_pages)) < 1000:
            category_jobs = [(f'NetEase artist category {category}', netease_category_artists, category)
                             for category in NETEASE_CATEGORIES]
            category_pages = fetch_all(pool, category_jobs)
            logging.info('NetEase category fallback: %d/%d feeds, %d rows',
                         sum(map(bool, category_pages)), len(category_pages), sum(map(len, category_pages)))
            netease_pages.extend(category_pages)
        ne_charts = charts[:len(ne_chart_ids)]
        discovery = list(interleave([*(chart_credits(chart) for chart, discover in zip(ne_charts, ne_chart_ids.values())
                                       if discover), signed_artists]))
        qq_pages = artist_pages[len(ne_jobs):]
        qq_areas = defaultdict(list)
        for (_, _, area, _), page in zip(qq_jobs, qq_pages):
            qq_areas[area].extend(page)
        qq_regions = [list(interleave(qq_areas[area] for area in areas)) for areas in QQ_HEAD_AREAS]
        client_head_artists = list(interleave(region[:HEAD_ARTISTS_PER_REGION] for region in
                                              [*interleave((ne_regions, qq_regions)), discovery]))
        for label, pages in (('NetEase artists', netease_pages),
                             ('QQ artists', qq_pages),
                             ('Charts', charts)):
            logging.info('%s: %d/%d feeds, %d rows', label, sum(map(bool, pages)),
                         len(pages), sum(map(len, pages)))
        def ranked_pages():
            return [client_head_artists, *interleave((netease_pages, qq_pages)), discovery]

        payload, hot_order = build_lexicon(ranked_pages(), charts, existing)
        if len(payload['artists']) < 10000:
            # The regional lists overlap with the global list. Fill the remaining places
            # from subsequent popularity-ranked global pages when the baseline falls short.
            extra_jobs = [(f'QQ singers -100, page {page}', qq_artists, -100, page)
                          for page in range(41, 81)]
            extra_pages = fetch_all(pool, extra_jobs)
            logging.info('QQ supplemental artists: %d/%d feeds, %d rows',
                         sum(map(bool, extra_pages)), len(extra_pages), sum(map(len, extra_pages)))
            qq_pages.extend(extra_pages)
            payload, hot_order = build_lexicon(ranked_pages(), charts, existing)

        names = catalog_names(payload)

        netease_head = regional_artist_directory(ne_regions, names)
        netease_discovery = artist_directory(chain(NETEASE_CURATED_ARTISTS, discovery), names,
                                             NETEASE_DISCOVERY_ARTISTS, netease_head.values())
        netease_deep = netease_head | netease_discovery
        ne_tail = artist_directory(chain.from_iterable([*netease_pages, *ne_regions, signed_artists,
                                                       *(chart_credits(chart) for chart in ne_charts)]),
                                   names, excluded=chain(prior_catalog, netease_deep.values()))
        netease = netease_deep | ne_tail
        qq_head = regional_artist_directory(qq_regions, names, qq_limit)
        qq_charts = charts[len(ne_charts):len(ne_charts) + len(QQ_TOP_IDS)]
        qq_tail = artist_directory(chain.from_iterable([*qq_pages, *(chart_credits(chart) for chart in qq_charts)]),
                                   names, qq_limit - len(qq_head), qq_head.values())
        qq = qq_head | {mid: name for mid, name in qq_tail.items() if name not in prior_catalog}
        logging.info('Artist song requests: %d NetEase (%d regional, %d discovery), %d QQ (%d regional)',
                     len(netease), len(netease_head), len(netease_discovery), len(qq), len(qq_head))
        ne_results = [pool.submit(safe_fetch, f'NetEase artist {artist_id}',
                                  netease_songs if artist_id in netease_deep else netease_hot_songs, artist_id)
                      for artist_id in netease]
        mids = list(qq)
        qq_results = [qq_pool.submit(safe_fetch, 'QQ artist batch', qq_songs_batch, mids[start:start + QQ_BATCH_SIZE])
                      for start in range(0, len(mids), QQ_BATCH_SIZE)]
        netease_rows = {name: result.result() for name, result in zip(netease.values(), ne_results)}
        qq_rows = {qq[mid]: songs for result in qq_results
                   for mid, songs in (result.result() or {}).items()}
        logging.info('Artist song feeds succeeded: %d/%d NetEase, %d/%d QQ',
                     sum(map(bool, netease_rows.values())), len(netease),
                     sum(map(bool, qq_rows.values())), len(qq))
        priority = dict.fromkeys(chain(interleave((netease_head.values(), qq_head.values())),
                                       netease_discovery.values()))
        return payload, hot_order, build_catalog(payload, charts, prior_catalog, netease_rows, qq_rows, priority)


def build_lexicon(artist_pages, charts, existing):
    artists = {}
    curated = {}
    claims = defaultdict(set)

    def add_artist(raw_name, aliases=()):
        name = artist_name(raw_name)
        if not name:
            return
        canonical = key(name)
        if canonical in curated or canonical in DIRECTORY_NOISE:
            return
        artists.setdefault(canonical, name)
        for alias in aliases:
            if alias := artist_name(alias):
                normalized = key(alias)
                if normalized != canonical and normalized not in DIRECTORY_NOISE:
                    claims[normalized].add(canonical)

    for name, aliases in CURATED.items():
        add_artist(name)
        for alias in aliases:
            if alias := artist_name(alias):
                normalized = key(alias)
                if normalized != key(name):
                    curated[normalized] = key(name)

    # Preserve historical canonicals before considering new, possibly noisy alias claims.
    old_names = {key(name): name for name in existing.get('artists', [])}
    for name in old_names.values():
        add_artist(name)
    for alias, name in existing.get('aliases', {}).items():
        if artist_name(alias) and key(name) in artists:
            claims[key(alias)].add(key(name))

    # Establish the directory's identities first. Resolve chart-only aliases against it
    # without letting a translated chart credit create a second canonical entry.
    for page in artist_pages:
        for name, aliases, *_ in page:
            add_artist(name, aliases)

    def alias_targets():
        return {
            alias: next(iter(targets)) for alias, targets in claims.items()
            if len(targets) == 1 and alias not in artists
        } | curated

    directory_aliases = alias_targets()
    titles = defaultdict(set)
    heat = Counter()
    for chart in charts:
        seen = set()
        for rank, (title, credits) in enumerate(chart, start=1):
            credited_keys = set()
            for name, aliases, *_ in credits:
                normalized = key(artist_name(name))
                canonical = directory_aliases.get(normalized, normalized)
                if canonical == normalized:
                    add_artist(name, aliases)
                credited_keys.add(canonical)
            normalized_title = song_key(title)
            if not normalized_title:
                continue
            titles[normalized_title].update(credited_keys or {''})
            if normalized_title not in seen:
                heat[normalized_title] += 1000 // rank
                seen.add(normalized_title)

    aliases = alias_targets()
    hot_songs = {}
    for title, credits in titles.items():
        resolved = {aliases.get(credit, credit) for credit in credits}
        if len(resolved) == 1:
            canonical = next(iter(resolved))
            if canonical in artists:
                hot_songs[title] = artists[canonical]
    hot_order = sorted(hot_songs, key=lambda title: (-heat[title], title))
    for title, name in existing.get('hotSongs', {}).items():
        canonical = aliases.get(key(name), key(name))
        if title and title not in titles and song_key(title) == title and canonical in artists:
            hot_songs[title] = artists[canonical]
            hot_order.append(title)
    hot_order = hot_order[:MAX_HOT_SONGS]

    # Update the front from current feed ranks and keep prior order for artists
    # absent from the directories.
    order = dict.fromkeys(key(name) for name in CURATED)
    for page in artist_pages:
        order.update(dict.fromkeys(key(credit[0]) for credit in page))
    order.update(dict.fromkeys(artists))
    payload = {
        'schemaVersion': SCHEMA,
        'artists': [artists[canonical] for canonical in order if canonical in artists],
        'aliases': {alias: artists[canonical] for alias, canonical in sorted(aliases.items())},
        'hotSongs': {title: hot_songs[title] for title in sorted(hot_order)},
    }
    return payload, hot_order


def catalog_names(payload):
    names = {}
    for name in payload['artists']:
        names.setdefault(catalog_key(name), name)
    for alias, name in payload['aliases'].items():
        names.setdefault(catalog_key(alias), names[catalog_key(name)])
    return names


def build_catalog(payload, charts, previous, netease, qq, priority=()):
    names = catalog_names(payload)
    tracks = defaultdict(dict)

    def add(artist, songs):
        target = tracks[artist]
        for raw in songs:
            if len(target) >= MAX_ARTIST_SONGS:
                break
            if title := catalog_song(raw):
                target.setdefault(catalog_key(title), title)

    def add_artist_sources(artist):
        add(artist, interleave((netease.get(artist, []), qq.get(artist, []))))

    for chart in charts:
        for title, credits in chart:
            for name, *_ in credits:
                if artist := names.get(catalog_key(name)):
                    add(artist, [title])
    for artist in priority:
        add_artist_sources(artist)
    for artist, songs in previous.items():
        if canonical := names.get(catalog_key(artist)):
            add(canonical, songs)
    for artist in dict.fromkeys([*netease, *qq]):
        if artist not in priority:
            add_artist_sources(artist)
    return {artist: list(tracks[artist].values()) for artist in dict.fromkeys(chain(priority, tracks))
            if tracks[artist]}


def merge_musicbrainz(path, payload, catalog):
    names = catalog_names(payload)
    candidates = defaultdict(dict)
    with path.open(encoding='utf-8-sig', newline='') as stream:
        rows = csv.DictReader(stream)
        if not {'artist_credit_name', 'recording_name', 'score'} <= set(rows.fieldnames or []):
            raise ValueError('missing canonical MusicBrainz columns')
        for row in rows:
            artist = names.get(catalog_key(row['artist_credit_name']))
            if not artist or len(catalog.get(artist, [])) >= MAX_ARTIST_SONGS:
                continue
            title = catalog_song(row['recording_name'])
            if not title:
                continue
            try:
                score = int(row['score'])
            except (TypeError, ValueError):
                continue
            normalized = catalog_key(title)
            tracks = candidates[artist]
            if normalized in tracks and tracks[normalized][0] >= score:
                continue
            if normalized not in tracks and len(tracks) == MAX_ARTIST_SONGS:
                lowest = min(tracks, key=tracks.get)
                if tracks[lowest][0] >= score:
                    continue
                del tracks[lowest]
            tracks[normalized] = (score, title)
    for artist, tracks in candidates.items():
        songs = catalog.setdefault(artist, [])
        merged = {catalog_key(title): title for title in songs}
        for _, title in sorted(tracks.values(), key=lambda entry: (-entry[0], entry[1])):
            merged.setdefault(catalog_key(title), title)
        catalog[artist] = list(merged.values())[:MAX_ARTIST_SONGS]


def artist_song_index(artists, catalog, maximum_artists, maximum_songs):
    indexed = {}
    for index, name in enumerate(artists):
        if songs := catalog.get(name):
            indexed[str(index)] = songs[:maximum_songs]
            if len(indexed) == maximum_artists:
                break
    return indexed


def add_client_songs(payload, catalog):
    for depth in range(40, 0, -1):
        payload['artistSongs'] = artist_song_index(payload['artists'], catalog, CLIENT_ARTISTS, depth)
        if len(compressed_payload(payload)) <= MAX_CLIENT_GZIP:
            return
    raise ValueError('client lexicon exceeds compressed size budget')


def bundled_seed(payload, hot_order, catalog=None):
    hot_titles = hot_order[:800]
    # Reserve space for chart entrants, then fill the rest in directory order.
    required = {payload['hotSongs'][title] for title in hot_titles}
    ranked = [artist for artist in payload['artists'] if artist not in required]
    included = required | set(ranked[:2500 - len(required)])
    artists = [artist for artist in payload['artists'] if artist in included]
    artist_rank = {name: index for index, name in enumerate(artists)}
    aliases = payload['aliases']
    priority = dict.fromkeys(key(alias) for names in CURATED.values() for alias in names)
    priority.update(dict.fromkeys(sorted(aliases, key=lambda alias: artist_rank.get(aliases[alias], len(artists)))))
    seed_aliases = [alias for alias in priority if aliases.get(alias) in artist_rank][:800]
    seed = {
        'schemaVersion': SCHEMA,
        'artists': artists,
        'aliases': {alias: aliases[alias] for alias in seed_aliases},
        'hotSongs': {title: payload['hotSongs'][title] for title in hot_titles},
    }
    if catalog is not None:
        for depth in range(15, 0, -1):
            seed['artistSongs'] = artist_song_index(artists, catalog, 200, depth)
            if len(compact_json(seed)) + 64 <= MAX_SEED:
                break
        else:
            raise ValueError('bundled seed exceeds size budget')
    return seed


def compact_json(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode()


def compressed_payload(payload):
    buffer = BytesIO()
    with gzip.GzipFile(fileobj=buffer, mode='wb', compresslevel=9, mtime=0) as stream:
        stream.write(compact_json(payload))
    return buffer.getvalue()


def decode_payload(data):
    if len(data) > MAX_GZIP:
        raise ValueError('compressed lexicon exceeds size limit')
    with gzip.GzipFile(fileobj=BytesIO(data)) as stream:
        raw = stream.read(MAX_RAW + 1)
    if len(raw) > MAX_RAW:
        raise ValueError('decompressed lexicon exceeds size limit')
    payload = json.loads(raw)
    validate_payload(payload)
    return payload


def validate_payload(payload):
    if not isinstance(payload, dict) or type(payload.get('schemaVersion')) is not int or payload['schemaVersion'] != SCHEMA:
        raise ValueError('unsupported lexicon schema')
    artists = payload['artists']
    if not isinstance(artists, list) or any(not name or artist_name(name) != name for name in artists):
        raise ValueError('invalid artists')
    canonical = {key(name) for name in artists}
    if len(canonical) != len(artists):
        raise ValueError('invalid artists')
    names = set(artists)
    for alias, name in payload['aliases'].items():
        if alias in canonical or not artist_name(alias) or key(alias) != alias or name not in names:
            raise ValueError('invalid artist alias')
    for title, name in payload['hotSongs'].items():
        if not title or song_key(title) != title or name not in names:
            raise ValueError('invalid hot song')
    for index, songs in payload.get('artistSongs', {}).items():
        if (not re.fullmatch(r'0|[1-9][0-9]*', index) or int(index) >= len(artists)
                or not valid_catalog_songs(songs, 40)):
            raise ValueError('invalid client artist songs')


def valid_catalog_songs(songs, limit=MAX_ARTIST_SONGS):
    return (isinstance(songs, list) and 0 < len(songs) <= limit
            and all(title and catalog_song(title) == title for title in songs)
            and len({catalog_key(title) for title in songs}) == len(songs))


def counts(payload):
    result = {f'{singular}Count': len(payload[plural]) for singular, plural in (
        ('artist', 'artists'), ('alias', 'aliases'), ('hotSong', 'hotSongs'))}
    if 'artistSongs' in payload:
        result['artistSongArtistCount'] = len(payload['artistSongs'])
        result['artistSongCount'] = sum(map(len, payload['artistSongs'].values()))
    return result


def version_tuple(value):
    if not re.fullmatch(r'[0-9]{4}\.[0-9]{2}\.[0-9]{2}(?:\.[0-9]+)?', value):
        raise ValueError('invalid version format')
    parts = tuple(map(int, value.split('.')))
    return (*parts, 0) if len(parts) == 3 else parts


def next_version(previous, now):
    day = (now.year, now.month, now.day, 0)
    previous_version = version_tuple(previous['version']) if previous else day
    year, month, date, build = max(day, previous_version)
    return f'{year:04}.{month:02}.{date:02}.{build + 1}'


def manifest_for(payload, data, previous, now):
    return {
        'schemaVersion': SCHEMA, 'version': next_version(previous, now),
        'generatedAt': now.isoformat(timespec='seconds').replace('+00:00', 'Z'),
        **counts(payload), 'sha256': sha256(data).hexdigest(), 'size': len(data), 'file': FILE,
    }


def verify(output):
    with (output / 'manifest.json').open('rb') as stream:
        raw_manifest = stream.read(MAX_MANIFEST + 1)
    if len(raw_manifest) > MAX_MANIFEST:
        raise ValueError('manifest exceeds size limit')
    manifest = json.loads(raw_manifest)
    if (type(manifest['schemaVersion']) is not int or manifest['schemaVersion'] != SCHEMA
            or manifest['file'] != FILE):
        raise ValueError('unsupported manifest schema or filename')
    version_tuple(manifest['version'])
    datetime.fromisoformat(manifest['generatedAt'].replace('Z', '+00:00'))
    with (output / FILE).open('rb') as stream:
        data = stream.read(MAX_GZIP + 1)
    if len(data) > MAX_GZIP or len(data) != manifest['size'] or sha256(data).hexdigest() != manifest['sha256']:
        raise ValueError('lexicon size or SHA-256 mismatch')
    payload = decode_payload(data)
    if (len(payload['artists']) < MIN_ARTISTS
            or any(manifest[field] != value for field, value in counts(payload).items())):
        raise ValueError('lexicon count mismatch')
    return manifest


def write_atomic(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(data)
            stream.close()
            temporary.chmod(0o644)
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def catalog_aliases(payload, catalog):
    entries = {catalog_key(name) for name in catalog}
    return {alias: catalog_key(name) for alias, name in sorted(catalog_names(payload).items())
            if alias not in entries and catalog_key(name) in entries}


def catalog_blob(name, songs, version):
    return compressed_payload({'version': version, 'artist': name, 'songs': songs})


def fit_catalog(catalog, version):
    # Catalog order reserves space for the regional and discovery catalogs first.
    fitted = {}
    remaining = MAX_CATALOG_DATA
    for name, songs in catalog.items():
        size = len(catalog_blob(name, songs, version))
        if size <= remaining:
            fitted[name] = songs
            remaining -= size
    if len(fitted) < len(catalog):
        logging.info('Server catalog budget retained %d/%d artists', len(fitted), len(catalog))
    if not fitted:
        raise ValueError('no artist song catalogs within server size budget')
    return fitted


def write_catalog(directory, catalog, aliases, version):
    data = bytearray()
    entries = {}
    song_count = 0
    for name, songs in sorted(catalog.items(), key=lambda pair: catalog_key(pair[0])):
        body = {'version': version, 'artist': name, 'songs': songs}
        if not valid_catalog_songs(songs) or len(compact_json(body)) > MAX_ARTIST_BYTES:
            raise ValueError(f'invalid catalog songs for {name!r}')
        blob = catalog_blob(name, songs, version)
        entries[catalog_key(name)] = [len(data), len(blob)]
        data.extend(blob)
        song_count += len(songs)
    index = {'schemaVersion': SCHEMA, 'version': version, 'artistCount': len(entries),
             'songCount': song_count, 'aliases': aliases, 'entries': entries,
             'dataSha256': sha256(data).hexdigest()}
    write_atomic(directory / CATALOG_DATA, data)
    write_atomic(directory / CATALOG_INDEX, compact_json(index) + b'\n')


def read_catalog(directory):
    index = json.loads((directory / CATALOG_INDEX).read_bytes())
    if index['schemaVersion'] != SCHEMA:
        raise ValueError('unsupported server catalog schema')
    version_tuple(index['version'])
    data = (directory / CATALOG_DATA).read_bytes()
    if sha256(data).hexdigest() != index['dataSha256']:
        raise ValueError('server catalog SHA-256 mismatch')
    catalog = {}
    offset = 0
    for normalized, (start, length) in index['entries'].items():
        if start != offset or not 0 < length <= MAX_ARTIST_BYTES or start + length > len(data):
            raise ValueError('invalid artist catalog range')
        with gzip.GzipFile(fileobj=BytesIO(data[start:start + length])) as stream:
            raw = stream.read(MAX_ARTIST_BYTES + 1)
        if len(raw) > MAX_ARTIST_BYTES:
            raise ValueError('artist catalog exceeds size limit')
        artist = json.loads(raw)
        if (artist['version'] != index['version'] or not artist_name(artist['artist'])
                or normalized != catalog_key(artist['artist']) or not valid_catalog_songs(artist['songs'])):
            raise ValueError('invalid artist catalog entry')
        catalog[artist['artist']] = artist['songs']
        offset += length
    if (offset != len(data) or len(catalog) != index['artistCount']
            or sum(map(len, catalog.values())) != index['songCount']
            or any(catalog_key(alias) != alias or alias in index['entries'] or target not in index['entries']
                   for alias, target in index['aliases'].items())):
        raise ValueError('invalid artist catalog index')
    return index, catalog


def verify_catalog(output, directory, manifest):
    index, catalog = read_catalog(directory)
    if index['version'] != manifest['version'] or not catalog:
        raise ValueError('client and server catalog versions differ or server catalog is empty')
    payload = decode_payload((output / FILE).read_bytes())
    if index['aliases'] != catalog_aliases(payload, catalog):
        raise ValueError('server aliases do not match the client lexicon')
    for position, songs in payload.get('artistSongs', {}).items():
        name = payload['artists'][int(position)]
        if catalog.get(name, [])[:len(songs)] != songs:
            raise ValueError('client artist songs do not match the server catalog')
    return index


def write_outputs(output, payload, hot_order, seed_path, catalog_dir=None, catalog=None):
    previous = verify(output) if (output / 'manifest.json').exists() else None
    now = datetime.now(timezone.utc)
    if catalog_dir is not None:
        catalog = fit_catalog(catalog, next_version(previous, now))
        add_client_songs(payload, catalog)
    validate_payload(payload)
    data = compressed_payload(payload)
    if len(data) > MAX_GZIP or len(compact_json(payload)) > MAX_RAW:
        raise ValueError('generated lexicon exceeds client size limits')
    unchanged = False
    if previous is not None:
        # The chart data can be unchanged even if a different zlib version
        # produces different compressed bytes.
        unchanged = decode_payload((output / FILE).read_bytes()) == payload
    aliases = catalog_aliases(payload, catalog) if catalog is not None else None
    if catalog_dir is not None and unchanged:
        if (catalog_dir / CATALOG_INDEX).exists():
            previous_index, previous_catalog = read_catalog(catalog_dir)
            unchanged = (previous_index['version'] == previous['version']
                         and previous_catalog == catalog and previous_index['aliases'] == aliases)
        else:
            unchanged = False
    if not unchanged:
        manifest = manifest_for(payload, data, previous, now)
        if catalog_dir is not None:
            write_catalog(catalog_dir, catalog, aliases, manifest['version'])
        write_atomic(output / FILE, data)
        write_atomic(output / 'manifest.json', compact_json(manifest) + b'\n')
    manifest = verify(output)
    if seed_path is not None:
        seed = bundled_seed(payload, hot_order, catalog)
        seed['version'] = manifest['version']
        validate_payload(seed)
        write_atomic(seed_path, compact_json(seed) + b'\n')
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--merge-existing', nargs='?', const=OUTPUT / FILE, type=Path, metavar='LEXICON_GZ')
    parser.add_argument('--musicbrainz-canonical', type=Path, metavar='CSV')
    parser.add_argument('--qq-artists', type=int, default=2100, help='maximum QQ artist catalogs to fetch')
    parser.add_argument('--no-seed', action='store_true')
    parser.add_argument('--verify', action='store_true', help='verify hosted artifacts without network access')
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format='%(levelname)s: %(message)s')
    try:
        if args.verify:
            manifest = verify(OUTPUT)
        else:
            existing = {}
            prior_catalog = {}
            if args.merge_existing:
                with args.merge_existing.open('rb') as stream:
                    existing = decode_payload(stream.read(MAX_GZIP + 1))
                if (CATALOG / CATALOG_INDEX).exists():
                    _, prior_catalog = read_catalog(CATALOG)
            if args.qq_artists < 0:
                raise ValueError('--qq-artists must be nonnegative')
            payload, heat, catalog = collect(existing, prior_catalog, args.qq_artists)
            if args.musicbrainz_canonical:
                merge_musicbrainz(args.musicbrainz_canonical, payload, catalog)
            if len(payload['artists']) < MIN_ARTISTS:
                raise ValueError(f"only {len(payload['artists'])} artists after filtering, require {MIN_ARTISTS}")
            manifest = write_outputs(OUTPUT, payload, heat, None if args.no_seed else SEED, CATALOG, catalog)
        index = verify_catalog(OUTPUT, CATALOG, manifest)
        logging.info('Verified server catalog: %d artists, %d songs, %d bytes',
                     index['artistCount'], index['songCount'], (CATALOG / CATALOG_DATA).stat().st_size)
        print(compact_json(manifest).decode())
    except (OSError, zlib.error, EOFError, ValueError, TypeError, KeyError, AttributeError) as error:
        parser.exit(1, f'error: {error}\n')


if __name__ == '__main__':
    main()
