import { useQuery } from "@tanstack/react-query";
import { paperMatchesSchema, type MatchPlace, type PaperMatches } from "../shared/search";
import { libraryRequest } from "./libraryRequest";
import { noteUrl } from "./paperUrl";

/** Where each paper matches a search. */
export function usePaperMatches(query: string) {
  const q = query.trim();
  const matches = useQuery({
    queryKey: ["papers", "matches", q],
    queryFn: ({ signal }) => libraryRequest(`/api/papers/matches?${new URLSearchParams({ q })}`, paperMatchesSchema, { signal }),
    enabled: !!q,
    retry: false,
  });
  return new Map(q ? matches.data?.map((match) => [match.paperId, match]) : []);
}

/** A page opens with the words marked. A note opens at its highlight, or at its paper. */
export const placeUrl = (paperId: string, { kind, pageNumber, highlightId }: MatchPlace, query: string) =>
  kind === "note" ? noteUrl({ paperId, highlightId, pageNumber }) : `/paper/${paperId}?${new URLSearchParams({ page: String(pageNumber), words: query.trim() })}`;

export const placeName = ({ kind, pageNumber }: MatchPlace) => kind === "note" ? "Note" : `p. ${pageNumber}`;

/** One line has room for few words, so it starts shortly before the first match. */
export function shortLead(parts: MatchPlace["parts"]) {
  const [first, ...rest] = parts;
  if (!first || first.hit || first.text.length <= 24) return parts;
  return [{ text: `…${first.text.slice(-20).replace(/^\S*\s/, "")}`, hit: false }, ...rest];
}

export function MatchText({ parts }: Pick<MatchPlace, "parts">) {
  return <>{parts.map(({ text, hit }, index) => hit ? <mark key={index}>{text}</mark> : text)}</>;
}

export function PaperMatchList({ match, query }: { match: PaperMatches; query: string }) {
  const places = match.places.slice(0, 2);
  const more = match.pages + match.notes - places.length;
  return (
    <ul className="paper-matches" aria-label="Matches">
      {places.map((place, index) => (
        <li key={index}><a href={placeUrl(match.paperId, place, query)}><small>{placeName(place)}</small><span><MatchText parts={place.parts} /></span></a></li>
      ))}
      {more > 0 && <li className="paper-matches-more">{more} more {more === 1 ? "place" : "places"}</li>}
    </ul>
  );
}
