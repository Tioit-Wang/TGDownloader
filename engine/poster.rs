//! Inline posters from the stripped thumbnails already present in messages.
//! No network request, no cache and no bytes from protected content.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use grammers_client::{media::PhotoSize, tl::enums as e};

const LIMIT: usize = 12288;

fn stripped(media: &e::MessageMedia) -> Option<&[u8]> {
    match media {
        e::MessageMedia::Photo(photo) => {
            if photo.ttl_seconds.is_some() {
                return None;
            }
            let e::Photo::Photo(photo) = photo.photo.as_ref()? else {
                return None;
            };
            photo.sizes.iter().find_map(|size| match size {
                e::PhotoSize::PhotoStrippedSize(size) => Some(size.bytes.as_slice()),
                _ => None,
            })
        }
        e::MessageMedia::Document(document) => {
            if document.ttl_seconds.is_some() {
                return None;
            }
            let e::Document::Document(document) = document.document.as_ref()? else {
                return None;
            };
            document
                .thumbs
                .as_ref()?
                .iter()
                .find_map(|size| match size {
                    e::PhotoSize::PhotoStrippedSize(size) => Some(size.bytes.as_slice()),
                    _ => None,
                })
        }
        _ => None,
    }
}

fn encode(bytes: &[u8]) -> Option<String> {
    let jpeg = PhotoSize::desktop_avatar(bytes)?;
    if !jpeg.starts_with(&[0xff, 0xd8]) || !jpeg.ends_with(&[0xff, 0xd9]) {
        return None;
    }
    let data = STANDARD.encode(jpeg);
    (data.len() <= LIMIT).then_some(data)
}

pub(super) fn poster(media: Option<&e::MessageMedia>) -> Option<String> {
    encode(stripped(media?)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stripped_thumbnails_become_complete_bounded_jpegs() {
        for bytes in [&[1, 4, 4, 9][..], &[vec![1, 8, 8], vec![7; 8189]].concat()] {
            let text = encode(bytes).unwrap();
            assert!(text.len() <= LIMIT);
            assert!(!text.starts_with("data:"));
            let jpeg = STANDARD.decode(&text).unwrap();
            assert!(jpeg.starts_with(&[0xff, 0xd8]));
            assert!(jpeg.ends_with(&[0xff, 0xd9]));
        }
        for bad in [
            &[][..],
            &[1, 0, 0, 1],
            &[2, 4, 4, 1],
            &[vec![1, 4, 4], vec![0; 8190]].concat(),
        ] {
            assert!(encode(bad).is_none());
        }
        assert!(poster(None).is_none());
        assert!(poster(Some(&e::MessageMedia::Empty)).is_none());
    }
}
