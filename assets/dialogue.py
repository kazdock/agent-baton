"""Causal history accompanying a Baton packet."""

from collections import Counter
from html import escape
import heapq
import json
import re
import uuid

from providers import PROVIDERS


HISTORY_OPEN = "<reference_conversations>"
STRUCTURAL_TAG = re.compile(r"<(?=/?(?:reference_conversations|conversation|user|assistant)(?=[\s/>]))", re.I)


def render_turn(role, text):
    body = STRUCTURAL_TAG.sub("&lt;", text)
    if "\n" in body or "\r" in body:
        return f"<{role}>\n\n{body}\n\n</{role}>"
    return f"<{role}>{body}</{role}>"


class Dialogue:
    def __init__(self):
        # Stable turn ID -> (parent IDs, speaker, text). An empty turn preserves
        # causal links across a checkpoint or an omitted return quotation.
        self.nodes = {}
        self.origins = {}
        self.tips = []

    @classmethod
    def from_json(cls, raw):
        snapshot = json.loads(raw)
        graph = cls()
        graph.nodes = {key: (parents, speaker, text) for key, parents, speaker, text in snapshot["turns"]}
        graph.origins = {k: tuple(v) for k, v in snapshot.get("origins", {}).items()}
        graph.tips = snapshot["tips"]
        return graph

    def add(self, key, parents, speaker="", text="", origin=None):
        if key not in self.nodes or (text and not self.nodes[key][2]):
            self.nodes[key] = (list(dict.fromkeys(parents)), speaker, text)
        if origin:
            self.origins[key] = origin

    def include(self, snapshot):
        for key, (parents, speaker, text) in snapshot.nodes.items():
            self.add(key, parents, speaker, text, snapshot.origins.get(key))

    def omit(self, keys):
        # Apply destination-specific exclusions after merging every route.
        for key in self.nodes.keys() & keys:
            parents, _, _ = self.nodes[key]
            self.nodes[key] = (parents, "", "")

    def save(self, db, seq):
        snapshot = {
            "tips": self.tips,
            "origins": self.origins,
            "turns": [[key, *node] for key, node in self.nodes.items()],
        }
        db.execute("INSERT OR REPLACE INTO send_dialogues(seq,nodes) VALUES(?,?)",
                   (seq, json.dumps(snapshot, ensure_ascii=False)))

    def ordered_nodes(self):
        # A previously unseen ancestor may arrive later through another route.
        # Prefer receipt order among nodes whose parents are ready.
        children = {key: [] for key in self.nodes}
        pending = {}
        order = list(self.nodes)
        for index, (key, (parents, _, _)) in enumerate(self.nodes.items()):
            pending[key] = 0
            for parent in parents:
                if parent in children:
                    children[parent].append(index)
                    pending[key] += 1
        ready = [i for i, key in enumerate(order) if not pending[key]]
        while ready:
            key = order[heapq.heappop(ready)]
            yield key
            for index in children[key]:
                child = order[index]
                pending[child] -= 1
                if not pending[child]:
                    heapq.heappush(ready, index)

    def turns(self):
        return [(self.nodes[k][1], self.nodes[k][2]) for k in self.ordered_nodes()
                if self.nodes[k][2]]

    def render(self):
        # Project omitted nodes onto their nearest visible predecessors.
        frontier = {}
        edges = {}
        rank = {}
        for key in self.ordered_nodes():
            parents, _, text = self.nodes[key]
            candidates = dict.fromkeys(p for parent in parents for p in frontier.get(parent, ()))
            if len(candidates) > 1:
                # On a round trip the local predecessor is usually already an
                # ancestor of the incoming tip. That is a continuation, not a join.
                earliest = min(rank[p] for p in candidates)
                stack = [p for tip in candidates for p in edges[tip]]
                seen = set()
                while stack:
                    ancestor = stack.pop()
                    if ancestor not in seen and rank[ancestor] >= earliest:
                        seen.add(ancestor)
                        candidates.pop(ancestor, None)
                        stack.extend(edges[ancestor])
            if text:
                rank[key] = len(edges)
                edges[key] = list(candidates)
                frontier[key] = [key]
            else:
                frontier[key] = list(candidates)

        children = Counter(p for parents in edges.values() for p in parents)
        blocks = []
        membership = {}
        branched = (sum(not parents for parents in edges.values()) > 1
                    or any(len(parents) > 1 for parents in edges.values())
                    or any(count > 1 for count in children.values()))
        for key, parents in edges.items():
            _, speaker, text = self.nodes[key]
            if key in self.origins:
                provider, sid, role = self.origins[key]
            else:
                # Older speaker labels may be custom names or numbered aliases.
                role = "user" if speaker == "Me" else "assistant"
                label = re.sub(r" #\d+$", "", speaker)
                provider, sid = (label if label in PROVIDERS else ""), ""
            # Legacy aliases distinguish sessions even when no public ID is known.
            origin = (provider, sid, speaker if key not in self.origins else None)
            if (len(parents) == 1 and children[parents[0]] == 1
                    and blocks[membership[parents[0]]][0] == origin):
                number = membership[parents[0]]
            else:
                number = len(blocks)
                blocks.append((origin, [membership[p] + 1 for p in parents], []))
            membership[key] = number
            blocks[number][2].append(render_turn(role, text))

        if not blocks:
            return ""
        rendered = [f'<reference_conversations handoff="{uuid.uuid4().hex[:20]}">']
        for number, ((provider, sid, _), parents, lines) in enumerate(blocks, 1):
            attrs = ""
            if provider:
                attrs += f' source="{escape(provider, quote=True)}"'
            if sid:
                attrs += f' session_id="{escape(sid, quote=True)}"'
            if branched:
                attrs += f' index="{number}"'
                if parents:
                    refs = " ".join(map(str, parents))
                    attrs += f' parents="{refs}"'
            rendered.extend([f"<conversation{attrs}>", *lines, "</conversation>"])
        rendered.append("</reference_conversations>")
        return "\n".join(rendered)
