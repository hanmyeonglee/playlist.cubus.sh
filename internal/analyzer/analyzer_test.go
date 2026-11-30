package analyzer

import "testing"

func TestExtractYouTubeID(t *testing.T) {
	cases := []struct {
		in      string
		want    string
		wantErr bool
	}{
		{"https://www.youtube.com/watch?v=z2_Lrg6rRks", "z2_Lrg6rRks", false},
		{"https://youtu.be/X339RImcV2g", "X339RImcV2g", false},
		{"https://music.youtube.com/watch?v=fHI8X4OXluQ&si=abc", "fHI8X4OXluQ", false},
		{"z2_Lrg6rRks", "z2_Lrg6rRks", false},
		{"https://example.com/watch?v=z2_Lrg6rRks", "", true},
		{"not-a-valid-id", "", true},
	}
	for _, tc := range cases {
		got, err := ExtractYouTubeID(tc.in)
		if (err != nil) != tc.wantErr {
			t.Fatalf("ExtractYouTubeID(%q) err=%v, wantErr=%v", tc.in, err, tc.wantErr)
		}
		if got != tc.want {
			t.Fatalf("ExtractYouTubeID(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestCleanTitleArtist(t *testing.T) {
	title, artist := cleanTitleArtist(ytMetadata{Title: "권은비(KWON EUN BI) 'Underwater' MV", Channel: "WOOLIM"})
	if title != "Underwater" || artist != "권은비(KWON EUN BI)" {
		t.Fatalf("got title=%q artist=%q, want Underwater / 권은비(KWON EUN BI)", title, artist)
	}
	title2, artist2 := cleanTitleArtist(ytMetadata{Title: "Ed Sheeran - Shivers [Official Lyric Video]"})
	if title2 != "Shivers" || artist2 != "Ed Sheeran" {
		t.Fatalf("got title=%q artist=%q, want Shivers / Ed Sheeran", title2, artist2)
	}
}

func TestChooseVisualizerMode(t *testing.T) {
	if got := chooseVisualizerMode("none", 84, 0.04); got != "wave" {
		t.Fatalf("expected wave for calm instrumental, got %s", got)
	}
	if got := chooseVisualizerMode("synced", 141, 0.14); got != "drums" {
		t.Fatalf("expected drums for percussive track, got %s", got)
	}
	if got := chooseVisualizerMode("synced", 171, 0.08); got != "beat" {
		t.Fatalf("expected beat for fast synth track, got %s", got)
	}
}
