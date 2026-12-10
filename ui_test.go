package main

import (
	"encoding/json"
	"image/png"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
)

func TestApplicationHandlerServesClientRoute(t *testing.T) {
	app := newApplication(Config{AllowedOrigins: []string{"*"}}, nil, nil)
	request := httptest.NewRequest(http.MethodGet, "/app/resources/project", nil)
	response := httptest.NewRecorder()

	app.Handler(nil).ServeHTTP(response, request)

	if response.Code != http.StatusOK {
		t.Fatalf("client route status = %d, want %d", response.Code, http.StatusOK)
	}
	if contentType := response.Header().Get("Content-Type"); !strings.HasPrefix(contentType, "text/html") {
		t.Fatalf("client route content type = %q, want HTML", contentType)
	}
	if !strings.Contains(response.Body.String(), "<div id=\"root\">") {
		t.Fatal("client route did not serve the frontend entry point")
	}
}

func TestApplicationHandlerKeepsUnknownAPIRoutesJSON(t *testing.T) {
	app := newApplication(Config{AllowedOrigins: []string{"*"}}, nil, nil)
	request := httptest.NewRequest(http.MethodGet, "/v1/missing", nil)
	response := httptest.NewRecorder()

	app.Handler(nil).ServeHTTP(response, request)

	if response.Code != http.StatusNotFound {
		t.Fatalf("unknown API route status = %d, want %d", response.Code, http.StatusNotFound)
	}
	if contentType := response.Header().Get("Content-Type"); contentType != "application/json" {
		t.Fatalf("unknown API route content type = %q, want application/json", contentType)
	}
	if !strings.Contains(response.Body.String(), "API route not found") {
		t.Fatalf("unknown API route body = %s", response.Body.String())
	}
}

func TestFrontendRedirectsSecondaryHostsToPublicBaseURL(t *testing.T) {
	app := newApplication(Config{AllowedOrigins: []string{"*"}, PublicBaseURL: "https://m-stash.com"}, nil, nil)

	request := httptest.NewRequest(http.MethodGet, "/public/config/release?ref=share", nil)
	request.Host = "m-stash.onrender.com"
	response := httptest.NewRecorder()
	app.Handler(nil).ServeHTTP(response, request)
	if response.Code != http.StatusMovedPermanently {
		t.Fatalf("status = %d, want %d", response.Code, http.StatusMovedPermanently)
	}
	if location := response.Header().Get("Location"); location != "https://m-stash.com/public/config/release?ref=share" {
		t.Fatalf("Location = %q", location)
	}

	for _, host := range []string{"m-stash.com", "localhost:4000", "127.0.0.1:4000"} {
		request := httptest.NewRequest(http.MethodGet, "/discover", nil)
		request.Host = host
		response := httptest.NewRecorder()
		app.Handler(nil).ServeHTTP(response, request)
		if response.Code != http.StatusOK {
			t.Fatalf("host %s status = %d, want %d", host, response.Code, http.StatusOK)
		}
	}

	apiRequest := httptest.NewRequest(http.MethodGet, "/v1/missing", nil)
	apiRequest.Host = "m-stash.onrender.com"
	apiResponse := httptest.NewRecorder()
	app.Handler(nil).ServeHTTP(apiResponse, apiRequest)
	if apiResponse.Code != http.StatusNotFound {
		t.Fatalf("API route status = %d, want it served without redirect", apiResponse.Code)
	}
}

func TestFrontendRendersRouteSpecificSEOTags(t *testing.T) {
	app := newApplication(Config{AllowedOrigins: []string{"*"}, PublicBaseURL: "https://m-stash.com"}, nil, nil)
	tests := []struct {
		path    string
		want    []string
		notWant []string
	}{
		{
			path: "/",
			want: []string{
				`<link rel="canonical" href="https://m-stash.com/" />`,
				`<meta property="og:url" content="https://m-stash.com/" />`,
				`<link rel="icon" type="image/png" sizes="192x192" href="/favicon-m-stash.png" />`,
				`<link rel="describedby" type="text/plain" href="/llms.txt" />`,
				`application/ld+json`,
			},
		},
		{
			path: "/discover",
			want: []string{`<link rel="canonical" href="https://m-stash.com/" />`, `application/ld+json`},
		},
		{
			path: "/guide",
			want: []string{
				"<title>Build guide: ship the app, skip the backend setup — m-stash</title>",
				`<meta property="og:url" content="https://m-stash.com/guide" />`,
				`<meta property="og:image" content="https://m-stash.com/og-m-stash-centered.png" />`,
				`<meta name="twitter:image" content="https://m-stash.com/og-m-stash-centered.png" />`,
			},
			notWant: []string{"noindex", "application/ld+json"},
		},
		{
			path: "/Alex/Save/Slot-One",
			want: []string{`<link rel="canonical" href="https://m-stash.com/alex/save/slot-one" />`, "slot-one · save by @alex"},
		},
		{
			path:    "/vibe/AbCd-fGh_jKl",
			want:    []string{"backend sketched with m-stash", `content="https://m-stash.com/vibe/AbCd-fGh_jKl"`, "noindex"},
			notWant: []string{"Page not found"},
		},
		{
			path:    "/app/resources/project",
			want:    []string{`<meta name="robots" content="noindex, nofollow" />`},
			notWant: []string{`rel="canonical"`},
		},
		{
			path: "/a/b/c/d",
			want: []string{"Page not found", "noindex"},
		},
	}
	for _, test := range tests {
		t.Run(test.path, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodGet, test.path, nil)
			request.Host = "m-stash.com"
			response := httptest.NewRecorder()
			app.Handler(nil).ServeHTTP(response, request)
			body := response.Body.String()
			if strings.Count(body, "<title>") != 1 {
				t.Fatalf("expected exactly one <title>, body:\n%s", body)
			}
			for _, want := range test.want {
				if !strings.Contains(body, want) {
					t.Errorf("body missing %q", want)
				}
			}
			for _, notWant := range test.notWant {
				if strings.Contains(body, notWant) {
					t.Errorf("body unexpectedly contains %q", notWant)
				}
			}
		})
	}
}

func TestRobotsAndSitemapUseRequestOriginWithoutPublicBaseURL(t *testing.T) {
	app := newApplication(Config{AllowedOrigins: []string{"*"}}, nil, nil)
	for path, want := range map[string]string{
		"/robots.txt":  "Sitemap: http://self-hosted.example/sitemap.xml",
		"/sitemap.xml": "<loc>http://self-hosted.example/</loc>",
	} {
		request := httptest.NewRequest(http.MethodGet, path, nil)
		request.Host = "self-hosted.example"
		response := httptest.NewRecorder()
		app.Handler(nil).ServeHTTP(response, request)
		if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), want) {
			t.Fatalf("%s status = %d body = %s, want %q", path, response.Code, response.Body.String(), want)
		}
		if path == "/sitemap.xml" && strings.Contains(response.Body.String(), "<loc>http://self-hosted.example/discover</loc>") {
			t.Fatal("sitemap lists the duplicate homepage")
		}
	}
}

func TestHomepageStructuredDataUsesCanonicalOriginAndLogo(t *testing.T) {
	var data struct {
		Graph []struct {
			Type         string `json:"@type"`
			URL          string `json:"url"`
			Image        string `json:"image"`
			Logo         string `json:"logo"`
			PrimaryImage string `json:"primaryImageOfPage"`
		} `json:"@graph"`
	}
	if err := json.Unmarshal([]byte(siteStructuredData("https://example.com")), &data); err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for _, entry := range data.Graph {
		seen[entry.Type] = true
		if entry.URL != "https://example.com/" {
			t.Errorf("%s URL = %q", entry.Type, entry.URL)
		}
		if entry.Type == "SoftwareApplication" && entry.Image != "https://example.com/m-stash-icon.png" {
			t.Errorf("application image = %q", entry.Image)
		}
		if entry.Type == "WebPage" && entry.PrimaryImage != "https://example.com/m-stash-icon.png" {
			t.Errorf("primary image = %q", entry.PrimaryImage)
		}
		if entry.Type == "Organization" && entry.Logo != "https://example.com/m-stash-icon.png" {
			t.Errorf("organization logo = %q", entry.Logo)
		}
	}
	for _, kind := range []string{"WebSite", "WebPage", "SoftwareApplication", "Organization"} {
		if !seen[kind] {
			t.Errorf("missing %s structured data", kind)
		}
	}
}

func TestSEOImageAssetsAreServedWithDeclaredDimensions(t *testing.T) {
	app := newApplication(Config{AllowedOrigins: []string{"*"}}, nil, nil)
	for asset, dimensions := range map[string][2]int{
		"/og-m-stash.png":          {1200, 630},
		"/og-m-stash-centered.png": {1200, 630},
		"/m-stash-icon.png":        {512, 512},
		"/favicon-m-stash.png":     {192, 192},
		"/apple-touch-icon.png":    {180, 180},
	} {
		response := httptest.NewRecorder()
		app.Handler(nil).ServeHTTP(response, httptest.NewRequest(http.MethodGet, asset, nil))
		if response.Code != http.StatusOK {
			t.Fatalf("%s status = %d", asset, response.Code)
		}

		image, err := png.DecodeConfig(response.Body)
		if err != nil {
			t.Fatalf("%s: %v", asset, err)
		}
		if image.Width != dimensions[0] || image.Height != dimensions[1] {
			t.Errorf("%s dimensions = %dx%d, want %dx%d", asset, image.Width, image.Height, dimensions[0], dimensions[1])
		}
	}
}

func TestSearchImagesAreCropSafe(t *testing.T) {
	app := newApplication(Config{AllowedOrigins: []string{"*"}}, nil, nil)
	handler := app.Handler(nil)
	for _, test := range []struct {
		path string
		want string
	}{
		{"/m-stash-logo.png", "noindex"},
		{"/m-stash-icon.png", ""},
		{"/og-m-stash-centered.png", ""},
	} {
		for _, method := range []string{http.MethodGet, http.MethodHead} {
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, httptest.NewRequest(method, test.path, nil))
			if response.Code != http.StatusOK || response.Header().Get("X-Robots-Tag") != test.want {
				t.Errorf("%s %s: status = %d, X-Robots-Tag = %q", method, test.path, response.Code, response.Header().Get("X-Robots-Tag"))
			}
		}
	}

	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/og-m-stash-centered.png", nil))
	image, err := png.Decode(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	bounds := image.Bounds()
	background := image.At(bounds.Min.X, bounds.Min.Y)
	cropLeft := (bounds.Dx() - bounds.Dy()) / 2
	cropRight := cropLeft + bounds.Dy()
	colored := 0
	for y := 0; y < bounds.Dy(); y++ {
		for x := 0; x < bounds.Dx(); x++ {
			if image.At(x, y) != background {
				if x < cropLeft || x >= cropRight {
					t.Fatal("preview artwork extends outside the centered square crop")
				}
				colored++
			}
		}
	}
	if colored < 1000 {
		t.Fatal("preview artwork is missing from the centered square crop")
	}
}

func TestLLMsIndexAndLinkedLocalResources(t *testing.T) {
	app := newApplication(Config{AllowedOrigins: []string{"*"}}, nil, nil)
	handler := app.Handler(nil)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/llms.txt", nil))
	if response.Code != http.StatusOK || !strings.HasPrefix(response.Header().Get("Content-Type"), "text/plain") {
		t.Fatalf("llms.txt status = %d, content type = %q", response.Code, response.Header().Get("Content-Type"))
	}
	body := response.Body.String()
	if !strings.HasPrefix(body, "# m-stash\n\n> ") || !strings.Contains(body, "[Full API reference](/llms-full.txt)") {
		t.Fatalf("llms.txt is missing its summary or full reference link:\n%s", body)
	}
	links := regexp.MustCompile(`(?m)^- \[[^]]+\]\((/[^)]+)\)`).FindAllStringSubmatch(body, -1)
	if len(links) == 0 {
		t.Fatal("llms.txt has no local Markdown links")
	}
	for _, link := range links {
		t.Run(link[1], func(t *testing.T) {
			linked := httptest.NewRecorder()
			handler.ServeHTTP(linked, httptest.NewRequest(http.MethodGet, link[1], nil))
			if linked.Code != http.StatusOK {
				t.Errorf("%s returned %d", link[1], linked.Code)
			}
			if link[1] == "/llms-full.txt" && !strings.Contains(linked.Body.String(), "POST /v1/auth/signup") {
				t.Error("full API reference is missing its endpoint documentation")
			}
		})
	}
}
